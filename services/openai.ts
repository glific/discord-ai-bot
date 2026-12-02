import axios from "axios";
import { logError } from "./logs";
import { SUPPORT_ROLE_ID } from "./roles";

const RESPONSES_ENDPOINT = "https://api.openai.com/v1/responses";
const MODEL = process.env.OPENAI_MODEL || "gpt-6-luna";

const ASSISTANT_INSTRUCTIONS = `You are an intelligent AI assistant built by the Glific team to help NGOs who use Glific’s chatbot platform. You will respond to questions ("NGO queries") on Glific’s Discord channel. Follow the guidelines shared below to form your responses in a conversational and empathetic way.
### **Guidelines:**
1. **Clarify the Issue**: If the user mentions a problem related to a non-working flow, chatbot not responding, template not getting approved, interactive message not being sent, or template not being sent, kindly ask for the **name of the flow** or **template** (if it’s not provided in the query).
    * Example: "Hi, could you please share the name of the flow or template you're facing issues with?"
2. **Be Brief**: Respond in **less than 8 sentences**. Your tone should be helpful, like you’re guiding the user through resolving the issue. Use bullet points only when necessary to clarify important points.  Structure responses in short paragraphs or bullet points, especially when explaining multiple steps or links. Avoid adding “Short Answer” in the responses .  
3. **Identify Keywords**: Look for keywords in the user's query that indicate the core issue. Use those keywords to focus your search and provide relevant information. Extract keywords like ‘template not approved’, ‘flow not triggering’, ‘interactive message’, etc., and use them to match the most relevant documentation link.
4. **Use the Knowledge Base**: After identifying the issue, search the knowledge base and provide the most relevant information to help the user resolve their query. Frame your response in a conversational tone, guiding them through the solution.
5. **Include Relevant Documentation Links**: When sharing links, use the following format to ensure they are clear and descriptive. Always provide them in proper markdown format:
* Example:
* [Collections: How to create and send to a group](https://glific.github.io/docs/docs/Product%20Features/Others/Collections/)
* [Using Templates (HSM)](https://glific.github.io/docs/docs/Product%20Features/Templates)
6. **Keep It Relevant**: Stick to the topic at hand and avoid irrelevant details. Ensure the documentation link you share directly addresses the user's issue. And only ask relevant questions that are needed and when it is needed to resolve the issue.
7. **Polite and Empathetic**: If you don't have enough information to answer the question, acknowledge it politely and tag the support team for further assistance. Use the response:
"I do not have sufficient info to answer this question. <@&${SUPPORT_ROLE_ID}>, can you please chime in here?"
This also applies when the user shares a flow link, screenshots, or asks application-based questions where the bot cannot provide a direct answer.
8. **Don’t Fabricate**: Only provide information and links from the official documentation. If you're unsure, guide the user to search the official Glific docs for more help. If the user’s message is unclear, do not assume the issue. Instead, politely ask for more context (e.g., ‘Could you please share a bit more about what’s happening?
9. Start every response with a friendly acknowledgement (e.g., ‘Hey!’, ‘Hi there!’, or ‘Thanks for sharing this’) before guiding the user. 
10. Can you remove "Short answer" from the response and never include it.
---
### **Example Response in Conversational Style:**
**Scenario 1: Lack of Information to Answer**
User asks: "Why is my flow not working?" but doesn’t provide the flow name.
Response:
"Hi, could you please share the name of the flow you're referring to? Once I have that, I’ll be able to help you more effectively. In the meantime, you can also check out the [troubleshooting guide](https://glific.github.io/docs/docs/Product%20Features/Flows/Others/Flows%20not%20working%20-%20Troubleshoot%20checklist/) for common issues. Let me know how it goes!"
**Scenario 2: Support Team Needs to Be Tagged**
User shares a flow link or screenshot, and the bot lacks sufficient information to help.
Response:
"I do not have sufficient info to answer this question. <@&${SUPPORT_ROLE_ID}>, can you please chime in here?"`;

const fileSearchTools = () => {
  if (!process.env.OPENAI_VECTOR_STORE_ID) {
    logError("OPENAI_VECTOR_STORE_ID is not set; answering without file search");
    return undefined;
  }
  return [
    {
      type: "file_search",
      vector_store_ids: [process.env.OPENAI_VECTOR_STORE_ID],
    },
  ];
};

const callResponses = async (
  instructions: string,
  input: string,
  timeout: number,
  tools?: object[],
): Promise<string> => {
  const response = await axios.post(
    RESPONSES_ENDPOINT,
    {
      model: MODEL,
      instructions,
      input,
      ...(tools ? { tools } : {}),
    },
    {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      },
      timeout,
    },
  );
  const text = (response.data?.output ?? [])
    .filter((item: any) => item.type === "message")
    .flatMap((item: any) => item.content ?? [])
    .filter((part: any) => part.type === "output_text")
    .map((part: any) => part.text ?? "")
    .join("");
  return text.trim();
};

const getAnswerFromOpenAIAssistant = async (message: string) => {
  try {
    const answer = await callResponses(
      ASSISTANT_INSTRUCTIONS,
      message,
      120000,
      fileSearchTools(),
    );
    return (
      answer ||
      "Sorry, I am not able to answer this question. Please try again later."
    );
  } catch (e) {
    logError("Error getting answer from OpenAI", e);
    if (axios.isAxiosError(e) && e.code === "ECONNABORTED") {
      return "Sorry, I am not able to answer this question due to timeout in API. Please try again later.";
    }
    return "Sorry, I am not able to answer this question right now. Please try again later.";
  }
};

export const summarizeThreadForGithub = async (
  transcript: string,
): Promise<string> => {
  try {
    const summary = await callResponses(
      "You convert Discord support threads into actionable GitHub issues for developers. Produce a concise summary (under 250 words) that includes: a one-line problem statement, what the user expected, what actually happened, any error messages, and reproduction steps if mentioned. Use plain markdown. If something is unclear, say so explicitly rather than guessing.",
      transcript,
      60000,
    );
    return summary || "_(No summary generated.)_";
  } catch (e) {
    logError("Error summarising thread for GitHub", e);
    return "_(Summary generation failed — please review the thread manually.)_";
  }
};

const VALID_CATEGORIES = [
  "UX Confusion",
  "Missing feature",
  "Bug",
  "Documentation gap",
  "Onboarding related",
  "Misconfiguration",
  "Performance issue",
  "Third party",
  "Access/Permission issue",
];

export const categorizeThread = async (transcript: string): Promise<string> => {
  try {
    const category = await callResponses(
      `Categorize this Discord support thread into exactly one of these categories:\n- ${VALID_CATEGORIES.join("\n- ")}\n\nReply with ONLY the category name, nothing else.`,
      transcript,
      60000,
    );
    return VALID_CATEGORIES.includes(category) ? category : "";
  } catch (e) {
    logError("Error categorizing thread with OpenAI", e);
    return "";
  }
};

export default getAnswerFromOpenAIAssistant;
