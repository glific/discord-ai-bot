FROM node:26.14.0-alpine

# Node 26 images no longer bundle Yarn
RUN npm install -g yarn@1.22.22

WORKDIR /app

COPY package.json yarn.lock ./
COPY vendor ./vendor

RUN yarn install --frozen-lockfile

COPY . .

EXPOSE 8080

CMD ["yarn", "start"]
