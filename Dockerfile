FROM mcr.microsoft.com/playwright:v1.49.1-jammy
RUN npx -y playwright@1.49.1 install --with-deps chrome

WORKDIR /usr/src/app

COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build
CMD [ "npm", "start" ]