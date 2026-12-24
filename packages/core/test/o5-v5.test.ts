import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { WebSocketServer } from 'ws';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import { infoContextLimits } from '../src/plugins/o5-adapter/context-limits';
import { createWireCodec, DIALECTS_WITH_QUEUE_GATE, isSemanticDialect } from '../src/plugins/o5-adapter/wire-dialect';
import { withMediaModeUrl } from '../src/plugins/o5-adapter';
import { savedVoiceEndpointSchema, VOICE_DIALECTS } from '@cpmo/protocol';

const contexts: Context[] = [];
const servers: WebSocketServer[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const server of servers.splice(0)) {
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('semantic v5 compatibility', () => {
  const init = (input_mode: 'audio' | 'omni') => ({type:'session.init' as const,
    protocol_version:'5' as const,input_mode,mode:'full_duplex',fc_duplex:true,
    generate_audio:false,system:{segments:[],tools:[]}});
  it('encodes v5 init and preserves v4 encoding', () => {
    expect(createWireCodec('semantic-v5').encode(init('omni'))).toMatchObject({payload:{protocol_version:'5',input_mode:'omni'}});
    expect(isSemanticDialect('semantic-v5')).toBe(true);
    expect(DIALECTS_WITH_QUEUE_GATE).toContain('semantic-v5');
  });
  it('selects explicit mode without losing query parameters', () => {
    expect(withMediaModeUrl('wss://host/e/test/v1/realtime?foo=bar','video','semantic-v5'))
      .toBe('wss://host/e/test/v1/realtime?foo=bar&mode=omni');
    expect(withMediaModeUrl('wss://host/e/test/v1/realtime?mode=video','audio','semantic-v5'))
      .toBe('wss://host/e/test/v1/realtime?mode=audio');
  });
  it('requires exactly one frame for omni and none for audio', () => {
    const codec = createWireCodec('semantic-v5');
    codec.encode(init('omni'));
    const unit = {type:'input.append' as const,input_id:'u0',input:{input_id:'u0',audio:'AAAA'}};
    expect(()=>codec.encode(unit)).toThrow('exactly one');
    expect(codec.encode({...unit,input:{...unit.input,video_frames:['jpeg']}}))
      .toMatchObject({input:{audio_base64:'AAAA',video_frames:['jpeg'],sample_rate:16000}});
    codec.encode(init('audio'));
    expect(()=>codec.encode({...unit,input:{...unit.input,video_frames:['jpeg']}})).toThrow('must not');
  });
  it('retains standalone event and unit acknowledgment behavior', () => {
    const codec = createWireCodec('semantic-v5');
    codec.encode(init('audio'));
    expect(codec.encode({type:'input.standalone',text:'敲 7',origin:'notice'}))
      .toMatchObject({type:'input.standalone_event',content:'敲 7'});
    expect(codec.encode({type:'input.standalone',text:'敲 7',origin:'typed'}))
      .toMatchObject({type:'input.standalone_event',content:'敲 7'});
    codec.decode({type:'response.unit.started',unit_index:0,input_id:'u0'});
    expect(codec.decode({type:'response.unit.committed',unit_index:0}).events[0])
      .toMatchObject({input_id:'u0'});
  });
  it('reads explicit dynamic cache limits, not 128k in the model name', () => {
    expect(infoContextLimits({models:[{model:{profile_id:'t25-t28-128k',llm_context_limit:32768}}]}))
      .toEqual({contextTokens:32768});
  });

  it.each([
    { mediaMode: 'audio', limit: '4', fc: true },
    { mediaMode: 'video', limit: 'default', fc: true },
    { mediaMode: 'video', limit: '1', fc: true },
    { mediaMode: 'video', limit: '2', fc: false },
    { mediaMode: 'video', limit: '3', fc: true },
    { mediaMode: 'video', limit: '4', fc: true },
  ] as const)('sends v5 init over WebSocket ($mediaMode, slices=$limit, fc=$fc)', async ({ mediaMode, limit, fc }) => {
    const server = new WebSocketServer({host:'127.0.0.1',port:0});
    servers.push(server);
    await new Promise<void>((resolve) => server.once('listening',resolve));
    const address = server.address() as {port:number};
    let requestUrl = '';
    const received = new Promise<Record<string, any>>((resolve) => server.on('connection',(socket, request) => {
      requestUrl=request.url!;
      socket.once('message',(data) => resolve(JSON.parse(data.toString())));
    }));
    const ctx = new Context();
    contexts.push(ctx);
    ctx.plugin(SqliteService,{path:':memory:'});
    ctx.plugin(AgentBusService);
    ctx.plugin(configCenterPlugin);
    await ctx.start();
    for (const [key,value] of Object.entries({dialect:'semantic-v5',refAudioLang:'zh',generateAudio:true,
      backendWsUrl:`ws://127.0.0.1:${address.port}/e/eval/v1/realtime`,queueGate:false,
      standaloneEnabled:true})) {
      ctx.configCenter.set('o5-adapter',key,value);
    }
    if (limit !== 'default') ctx.configCenter.set('o5-adapter', 'maxSliceNums', limit);
    ctx.plugin(o5AdapterPlugin);
    await new Promise((resolve) => setImmediate(resolve));
    ctx.o5.resetTransport({ mediaMode, fc });
    expect(ctx.o5.pinSessionAudio()).toBeUndefined();
    ctx.o5.ws.send(ctx.o5.buildInit({taskPrompt:'test',tools:[]}));
    await ctx.o5.connect();
    const wire = await received;
    const expectedMode = mediaMode === 'video' ? 'omni' : 'audio';
    expect(requestUrl).toBe(`/e/eval/v1/realtime?mode=${expectedMode}&ref_audio_lang=zh`);
    expect(wire).toMatchObject({type:'session.init',payload:{protocol_version:'5',input_mode:expectedMode}});
    if (mediaMode === 'video' && limit !== 'default') {
      expect(wire.payload.max_slice_nums).toBe(Number(limit));
    } else {
      expect(wire.payload).not.toHaveProperty('max_slice_nums');
    }
    expect(wire.payload.tts_prompt_audio).toBeUndefined();
    expect(wire.payload.system.segments).toEqual([{ kind: 'text', text: 'test' }]);
    expect(ctx.o5.sessionAudioSha256).toEqual({});
    expect(ctx.o5.textChannelSupported).toBe(fc);
  });
});
