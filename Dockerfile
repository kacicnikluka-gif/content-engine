FROM node:18-slim

# Install Claude CLI globally
RUN npm install -g @anthropic-ai/claude-code

WORKDIR /app

COPY package*.json ./
RUN npm ci --production

COPY . .

# Create runtime directories
RUN mkdir -p memory state approved_posts

CMD ["node", "start.js"]
