import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { createHostGuard } from '../host-guard';
import { LOCAL_O55_ENDPOINT } from '@cpmo/protocol';

export const host = '127.0.0.1';
export const enginePort = 19095;
const endpoint = new URL(LOCAL_O55_ENDPOINT);
const port = Number(endpoint.port);

export interface GatewayOptions {
  port?: number;
  enginePort?: number;
}

function rejectUpgrade(socket: Duplex, status: number, reason: string) {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function prepareInit(raw: string, mode: string, reference: string): string {
  const message = JSON.parse(raw);
  const p = message.payload;
  if (message.type !== 'session.init' || !p || typeof p !== 'object' || Array.isArray(p)) throw new Error('Expected session.init');
  p.mode = 'full_duplex';
  p.input_mode ??= mode;
  if (p.fc_duplex) {
    p.config ??= {};
    p.config.unit_policy ??= p.unit_policy;
    p.system ??= {};
    p.system.segments ??= [];
    const audio = p.system.segments.find((segment: { kind: string }) => segment.kind === 'audio');
    p.tts_prompt_audio ??= audio?.audio ?? { source: 'base64', format: 'wav', data: reference };
    if (!audio) {
      p.system.segments.push({ kind: 'text', text: '请模仿以下音色回答：' }, { kind: 'audio', audio: p.tts_prompt_audio });
    }
  }
  return JSON.stringify(message);
}

// The native handler accepts tool_result[.delta/.done] and standalone_event without "input.".
export function upstream(raw: string): string | null {
  const message = JSON.parse(raw);
  if (message.type === 'session.close') return null;
  if (/^input\.(tool_result(\.(delta|done))?|standalone_event)$/.test(message.type)) {
    message.type = message.type.slice(6);
    return JSON.stringify(message);
  }
  return raw;
}

export async function gateway(options: GatewayOptions = {}) {
  const listenPort = options.port ?? port;
  const upstreamPort = options.enginePort ?? enginePort;
  let boundPort = listenPort;
  let reference: string | undefined;
  let backend: WebSocket | undefined;
  const model = {
    id: 'MiniCPM-o-5.5', object: 'model', llm_context_limit: 16384,
    capabilities: { request_types: ['audio_duplex', 'omni_duplex', 'omni_fc'], modes: ['audio', 'omni'] },
  };
  const guard = createHostGuard({}, () => boundPort);
  const server = createServer((req, res) => {
    if (!guard.checkRequest(req).ok) return res.writeHead(403).end();
    if (!reference) return res.writeHead(503).end();
    const path = req.url?.split('?')[0];
    if (path !== '/v1/info' && path !== '/v1/models') return res.writeHead(404).end();
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(path === '/v1/info' ? { models: [model] } : { object: 'list', data: [model] }));
  });
  const ws = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    if (!guard.checkUpgrade(req).ok) return rejectUpgrade(socket, 403, 'Forbidden');
    const pathname = req.url?.split('?')[0];
    if (pathname !== endpoint.pathname) return rejectUpgrade(socket, 404, 'Not Found');
    if (!reference) return rejectUpgrade(socket, 503, 'Service Unavailable');
    const voice = reference;
    const mode = new URLSearchParams(req.url?.split('?')[1]).get('mode') ?? 'audio';
    ws.handleUpgrade(req, socket, head, client => {
      client.on('error', () => client.terminate());
      const sendClient = (data: RawData | string, sendOptions?: { binary?: boolean }) => {
        if (client.readyState === WebSocket.OPEN) client.send(data, sendOptions ?? {});
      };
      const closeClient = (code?: number, reason?: string) => {
        if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) {
          client.close(code, reason);
        }
      };
      if (backend) {
        sendClient(JSON.stringify({ type: 'session.closed', reason: 'local_model_busy' }));
        return closeClient(1013, 'local_model_busy');
      }
      const engine = new WebSocket('ws://' + host + ':' + upstreamPort + '/backend', { handshakeTimeout: 5000 });
      backend = engine;
      let initialized = false;
      const timer = setTimeout(() => closeClient(1008, 'session.init timeout'), 15000);
      client.once('close', () => {
        clearTimeout(timer);
        // The native handler releases the session when its socket ends. Never race an HTTP close with it.
        engine.terminate();
      });
      engine.once('close', () => {
        if (backend === engine) backend = undefined;
        closeClient();
      });
      engine.on('error', () => closeClient(1011, 'engine offline'));
      engine.on('open', () => sendClient(JSON.stringify({ type: 'session.queue_done' })));
      engine.on('message', data => sendClient(data, { binary: false }));
      client.on('message', data => {
        if (engine.readyState !== WebSocket.OPEN) return closeClient(1008, 'wait for session.queue_done');
        try {
          if (initialized) {
            const frame = upstream(data.toString());
            if (frame !== null) return engine.send(frame);
            sendClient(JSON.stringify({ type: 'session.closed', reason: 'client_disconnected' }));
            return closeClient();
          }
          engine.send(prepareInit(data.toString(), mode, voice));
          initialized = true;
          clearTimeout(timer);
        } catch {
          closeClient(1008, 'invalid message');
        }
      });
    });
  });
  server.listen(listenPort, host);
  await once(server, 'listening');
  boundPort = (server.address() as AddressInfo).port;
  return {
    port: boundPort,
    ready: (wav: string) => { reference = wav; },
    close: () => {
      reference = undefined;
      for (const client of ws.clients) client.terminate();
      backend?.terminate();
      ws.close();
      server.close();
      server.closeAllConnections();
    },
  };
}
