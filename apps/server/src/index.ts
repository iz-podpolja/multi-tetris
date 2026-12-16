import { createServer, type Server } from 'node:https';
import geckos from '@geckos.io/server';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';

const app = new Hono();
const io = geckos();

app.get('/', (c) => {
  return c.text('Hello Hono!');
});

const port = 3001;
console.log(`Server is running on http://localhost:${port}`);

const server = serve({
  createServer,
  fetch: app.fetch,
  port,
}) as Server;

io.addServer(server);

io.onConnection((channel) => {
  channel.onDisconnect(() => {
    console.log(`${channel.id} got disconnected`);
  });

  channel.on('move', (data) => {
    console.log(`got ${data} from "move"`);
    // emit the "chat message" data to all channels in the same room
    io.room(channel.roomId).emit('move', data);
  });
});
