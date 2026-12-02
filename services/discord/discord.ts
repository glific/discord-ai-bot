import {
  ActionRowBuilder,
  ApplicationCommandOptionType,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChannelType,
  Client,
  ThreadChannel,
} from "discord.js";
import getAnswerFromOpenAIAssistant from "../openai";
import dayjs from "dayjs";
import { updateSheets, writeToSheets } from "../sheet";
import { logError } from "../logs";
import { SUPPORT_ROLE_ID } from "../roles";
import { getForumTags, getRatingButtons } from "../../constants";
import { recordTicketClosure } from "./commands/close";
import { createGitHubIssueFromThread } from "../github";

const DISCORD_MAX_CONTENT = 2000;

export const splitMessage = (
  content: string,
  maxLength = DISCORD_MAX_CONTENT,
): string[] => {
  if (content.length <= maxLength) return [content];

  const chunks: string[] = [];
  let remaining = content;

  while (remaining.length > maxLength) {
    let splitIdx = remaining.lastIndexOf("\n", maxLength);
    if (splitIdx <= 0) splitIdx = remaining.lastIndexOf(" ", maxLength);
    if (splitIdx <= 0) splitIdx = maxLength;

    chunks.push(remaining.slice(0, splitIdx));
    remaining = remaining.slice(splitIdx).trimStart();
  }

  if (remaining.length) chunks.push(remaining);
  return chunks;
};

export async function registerCommand(client: Client) {
  try {
    // Fetch the guild (server) where the bot is connected
    const guild = client.guilds.cache.get(process.env.GUILD_ID || "");

    if (guild) {
      // Create the command
      const command = await guild.commands.create({
        name: "askglific",
        description: "Ask a question to GPT model",
        options: [
          {
            name: "question",
            description: "The question you want to ask",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
        ],
      });

      const postCommand = await guild.commands.create({
        name: "post",
        description: "Share the post link",
        options: [
          {
            name: "link",
            description: "Share the post link",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
        ],
      });

      const closeTicketCommand = await guild.commands.create({
        name: "close-ticket",
        description: "Close the current support ticket",
        options: [
          {
            name: "description",
            description: "Description of the closure",
            type: ApplicationCommandOptionType.String,
            required: false,
          },
        ],
      });

      const supportMetrics = await guild.commands.create({
        name: "support-metrics",
        description: "Share support metrics",
        options: [
          {
            name: "days",
            description: "Number of days to fetch metrics for",
            type: ApplicationCommandOptionType.String,
            required: true,
          },
        ],
      });
      console.log(
        `Registered commands: ${command.name}, ${closeTicketCommand.name}, ${postCommand.name}, ${supportMetrics.name},`,
      );
    }
  } catch (error) {
    logError("Error registering command", error);
  }
}

export const onThreadCreate = async (thread: ThreadChannel) => {
  if (
    thread.parent?.type === ChannelType.GuildForum &&
    thread.parentId === process.env.CHANNEL_ID
  ) {
    const firstMessage = await thread.fetchStarterMessage();
    const threadId = thread.id;
    const title = thread.name;
    const message = firstMessage?.content ?? "";
    const author = firstMessage?.author.username ?? "";
    const createdAt = firstMessage?.createdTimestamp;

    thread.sendTyping();

    const answer = await getAnswerFromOpenAIAssistant(message);

    // Create feedback buttons for AI response
    const feedbackButtons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`query_resolved_${threadId}`)
        .setEmoji("✅")
        .setLabel("Query Resolved")
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`need_support_${threadId}`)
        .setEmoji("🆘")
        .setLabel("Need Support")
        .setStyle(ButtonStyle.Secondary),
    );

    // Send AI response with feedback buttons
    for (const chunk of splitMessage(answer)) {
      await thread.send({ content: chunk });
    }

    // Skip the feedback prompt when the bot already escalated to humans.
    if (!answer.includes(`<@&${SUPPORT_ROLE_ID}>`)) {
      await thread.send({
        content:
          "Was this helpful in resolving your query? Or do you need further support?",
        components: [feedbackButtons],
      });
    }

    let values = [
      [
        threadId,
        dayjs(createdAt).format("YYYY-MM-DD HH:mm"),
        author,
        title,
        "", //tags
        "", //First Response
        "", //Response time
        "", //Closed at
        "", //Closure Time,
        "", //Description,
        message,
        answer,
        "", // AI Feedback
        "", // Rating
        "", // Conversation
        "", // Issue Category
        "", // Dev Involved
      ],
    ];
    await writeToSheets(values);
  }
};

export const onThreadUpdate = async (
  oldThread: ThreadChannel,
  newThread: ThreadChannel,
) => {
  if (
    newThread.parent?.type === ChannelType.GuildForum &&
    newThread.parentId === process.env.CHANNEL_ID
  ) {
    let closureTime = "";
    let closedAt = "";
    let firstResponse = "";
    let responseTime = "";

    const oldTags = oldThread.appliedTags;
    const newTags = newThread.appliedTags;

    const removedTags = oldTags.filter((tag) => !newTags.includes(tag));
    const addedTags = newTags.filter((tag) => !oldTags.includes(tag));

    const createdTimestamp = newThread.createdTimestamp;
    const threadId = newThread.id;
    const appliedTagsIds = newThread.appliedTags;

    const tags = getForumTags(newThread.client);

    const appliedTagsNames = appliedTagsIds
      .map((id) => tags.find((tag) => tag.id === id)?.name)
      .filter(Boolean);

    const resolvedTag = tags.find((tag) => tag.name === "Resolved");

    const resolvedAdded =
      resolvedTag && addedTags.includes(resolvedTag.id);
    const resolvedRemoved =
      resolvedTag && removedTags.includes(resolvedTag.id);

    // By default only the Tags column is updated. Closure/response columns are
    // touched ONLY on the specific transition that should set or clear them, so
    // unrelated updates (another tag added, archive/unarchive, rename, slow-mode
    // change, …) never re-stamp "Closed at" / "Closure Time".
    let values: Record<string, string> = {
      Tags: appliedTagsNames.join(", "),
    };

    if (resolvedAdded) {
      // Ticket was just resolved — stamp the closure fields.
      closureTime = dayjs().diff(createdTimestamp, "minute").toString();
      closedAt = dayjs().format("YYYY-MM-DD HH:mm");
      values = {
        ...values,
        "Closed at": closedAt,
        "Closure Time": closureTime,
      };
    } else if (resolvedRemoved) {
      // Ticket was reopened — clear the closure fields.
      values = {
        ...values,
        "Closed at": "",
        "Closure Time": "",
      };
    }

    // First response is the moment the thread first receives any tag.
    if (oldTags.length === 0 && newTags.length > 0) {
      firstResponse = dayjs().format("YYYY-MM-DD HH:mm");
      responseTime = dayjs().diff(createdTimestamp, "minute").toString();
      values = {
        ...values,
        "First Response": firstResponse,
        "Response time": responseTime,
      };
    }

    await updateSheets(threadId, values);

    const devTag = tags.find((tag) => tag.name === "Dev");
    if (devTag && addedTags.includes(devTag.id)) {
      await createGitHubIssueFromThread(newThread);
    }
  }
};

export const handleAIFeedback = async (interaction: ButtonInteraction) => {
  const customId = interaction.customId;
  const thread = interaction.channel as ThreadChannel;
  const threadId = customId.split("_").slice(-1)[0];
  const queryResolved = customId.startsWith("query_resolved_");
  const needSupport = customId.startsWith("need_support_");

  try {
    await interaction.reply({
      content: `Recording your feedback...`,
      ephemeral: true,
    });
  } catch (error) {
    console.error("Interaction expired before feedback reply:", error);
    return;
  }

  try {
    if (threadId) {
      await updateSheets(threadId, {
        "AI Feedback": `${
          (queryResolved && "Yes") || (needSupport && "No") || "No response"
        }`,
      });
    }

    if (queryResolved) {
      await interaction.editReply({
        content: `Thanks for your feedback! Query marked as resolved ✅`,
      });

      await thread.send(
        `Great, thanks <@${interaction.user.id}>! I'll close this ticket now.\nIf you need further assistance with this, reply here to reopen.`,
      );

      // close the ticket when query is resolved
      await recordTicketClosure(
        thread,
        "Closed via AI feedback - Query resolved",
        dayjs().format("YYYY-MM-DD HH:mm"),
      );

      await thread.send({
        content: `**Please leave a quick rating to help us improve:**`,
        components: [getRatingButtons(thread.id)],
      });
    } else if (needSupport) {
      await thread.send(
        `Thanks for letting us know! <@&${SUPPORT_ROLE_ID}> has been notified and will assist you shortly.`,
      );
    }

    // Update the original message to show feedback received
    await interaction.message.edit({
      content: interaction.message.content,
      components: [], // Remove the buttons
    });
  } catch (error) {
    logError("Error handling AI feedback", error);
    await interaction.editReply({
      content:
        "❌ There was an error recording your feedback. Please try again.",
    });
  }
};
