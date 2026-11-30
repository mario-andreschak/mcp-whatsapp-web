import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { SimpleChat, SimpleContact, SimpleMessage, WhatsAppBackend } from '../src/services/backend.js';
import {
  ChatLimit, ChatLimitedBackend, chatKey, chatLimitFromEnv, limitBackend, parseChatEntry,
} from '../src/services/chat-limit.js';
import { VoiceTranscriber } from '../src/services/transcriber.js';
import { registerChatTools } from '../src/tools/chats.js';
import { registerContactTools } from '../src/tools/contacts.js';
import { registerMessageTools } from '../src/tools/messages.js';
import { registerMediaTools } from '../src/tools/media.js';

vi.mock('../src/utils/logger.js', () => ({ log: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const ALLOWED = '4915112345678@s.whatsapp.net';
const ALLOWED_LID = '111222333@lid';
const GROUP = '120363000000000000@g.us';
const STRANGER = '4917699999999@s.whatsapp.net';
const STRANGER_LID = '444555666@lid';

afterEach(() => { vi.unstubAllEnvs(); });

const chat = (id: string, timestamp = 1): SimpleChat => ({ id, name: id, isGroup: id.endsWith('@g.us'), unreadCount: 0, timestamp });
const contact = (id: string): SimpleContact => ({
  id, name: id, pushname: '', isMe: false, isUser: true, isGroup: false, isWAContact: true, isMyContact: true, number: id.split('@')[0]!,
});
const message = (id: string, chatId: string, overrides: Partial<SimpleMessage> = {}): SimpleMessage => ({
  id, chatId, body: `text ${id}`, from: chatId, to: 'me@s.whatsapp.net', timestamp: 1, fromMe: false, hasMedia: true, type: 'chat', ...overrides,
});

function fakeBackend() {
  const messages = new Map([
    ['in-1', message('in-1', ALLOWED)],
    ['in-lid', message('in-lid', ALLOWED_LID, { type: 'ptt' })],
    ['out-1', message('out-1', STRANGER, { type: 'ptt' })],
    ['group-1', message('group-1', GROUP, { from: STRANGER })],
  ]);
  const listeners: Array<(message: SimpleMessage) => void> = [];
  return {
    listeners,
    backend: 'baileys' as const,
    initialize: vi.fn(async () => {}),
    destroy: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
    isAuthenticated: vi.fn(() => true),
    getLatestQrCode: vi.fn(() => null),
    getLatestPairingCode: vi.fn(() => null),
    requestPairingCode: vi.fn(async () => 'ABCD1234'),
    waitForAuthOutcome: vi.fn(async () => {}),
    ensureReady: vi.fn(async () => {}),
    onSessionInvalidated: vi.fn(),
    getStatus: vi.fn(() => ({ backend: 'baileys' as const, authenticated: true, history: { state: 'available' as const, note: '' } })),
    chatAliases: vi.fn(async (ids: string[]) => ids.flatMap(id => chatKey(id) === ALLOWED ? [id, ALLOWED_LID] : [id])),
    searchContacts: vi.fn(async () => [contact(STRANGER), contact(ALLOWED), contact(ALLOWED_LID)]),
    getContactById: vi.fn(async (id: string) => contact(id)),
    listChats: vi.fn(async () => [chat(STRANGER, 9), chat(GROUP, 8), chat(ALLOWED_LID, 7), chat(STRANGER_LID, 6)]),
    getChatById: vi.fn(async (id: string) => chat(id)),
    getMessages: vi.fn(async (id: string) => [message('m', id)]),
    getMessageById: vi.fn(async (id: string) => messages.get(id) ?? null),
    sendMessage: vi.fn(async () => ({ id: 'sent', timestamp: 1 })),
    sendMedia: vi.fn(async () => ({ id: 'sent', timestamp: 1 })),
    sendMediaFromBase64: vi.fn(async () => ({ id: 'sent', timestamp: 1 })),
    sendVoiceNote: vi.fn(async () => ({ id: 'sent', timestamp: 1 })),
    downloadMedia: vi.fn(async () => ({ mimetype: 'audio/ogg', data: 'aGVsbG8=' })),
    sendReaction: vi.fn(async () => {}),
    onMessage: vi.fn((listener: (message: SimpleMessage) => void) => { listeners.push(listener); }),
    getVoiceTranscript: vi.fn((id: string) => `stored transcript of ${id}`),
    saveVoiceTranscript: vi.fn(),
  };
}

function limited(entries = ['+49 151 12345678', GROUP]) {
  const inner = fakeBackend();
  const backend = new ChatLimitedBackend(inner as unknown as WhatsAppBackend, new ChatLimit(entries));
  return { inner, backend };
}

describe('WHATSAPP_ALLOWED_CHATS parsing', () => {
  it('accepts the usual ways of writing a number and every chat id form', () => {
    for (const written of ['+49 151 12345678', '0049 151-1234 5678', '4915112345678', '+49 (151) 123/456.78', '4915112345678@c.us']) {
      expect(parseChatEntry(written)).toBe(ALLOWED);
    }
    expect(parseChatEntry(GROUP)).toBe(GROUP);
    expect(parseChatEntry('111222333@LID')).toBe(ALLOWED_LID);
    expect(parseChatEntry('4915112345678:12@s.whatsapp.net')).toBe(ALLOWED);
    expect(chatKey('4915112345678@c.us')).toBe(chatKey('4915112345678:3@s.whatsapp.net'));
  });

  it('stops on anything it cannot read instead of opening the account', () => {
    expect(() => parseChatEntry('0151 12345678')).toThrow('without country code');
    expect(() => parseChatEntry('Mum')).toThrow('not a phone number');
    expect(() => parseChatEntry('12')).toThrow('not a phone number');
    expect(() => parseChatEntry('someone@example.com')).toThrow('not a chat ID');
    expect(() => parseChatEntry('status@broadcast')).toThrow('not a chat ID');
    expect(() => chatLimitFromEnv('')).toThrow('lists no chat');
    expect(() => chatLimitFromEnv(' , ; ')).toThrow('lists no chat');
    expect(() => chatLimitFromEnv('+4915112345678, 0151 9')).toThrow('country code');
  });

  it('means no limit only when the setting is absent', () => {
    expect(chatLimitFromEnv(undefined)).toBeNull();
    vi.stubEnv('WHATSAPP_ALLOWED_CHATS', `+49 151 12345678; ${GROUP}\n4915112345678@c.us`);
    expect(chatLimitFromEnv()?.chats).toEqual([ALLOWED, GROUP]);
    const backend = fakeBackend() as unknown as WhatsAppBackend;
    expect(limitBackend(backend, null)).toBe(backend);
    expect(limitBackend(backend, chatLimitFromEnv())).toBeInstanceOf(ChatLimitedBackend);
  });
});

describe('ChatLimitedBackend', () => {
  it('refuses to send anywhere else, before the backend is asked', async () => {
    const { inner, backend } = limited();
    for (const to of [STRANGER, '4917699999999@c.us', STRANGER_LID, '120363999999999999@g.us', 'status@broadcast', '']) {
      await expect(backend.sendMessage(to, 'hi')).rejects.toThrow('WHATSAPP_ALLOWED_CHATS');
      await expect(backend.sendMedia(to, 'C:/file.png')).rejects.toThrow('WHATSAPP_ALLOWED_CHATS');
      await expect(backend.sendMediaFromBase64(to, 'aGk=', 'image/png')).rejects.toThrow('WHATSAPP_ALLOWED_CHATS');
      await expect(backend.sendVoiceNote(to, 'C:/note.ogg')).rejects.toThrow('WHATSAPP_ALLOWED_CHATS');
    }
    expect(inner.sendMessage).not.toHaveBeenCalled();
    expect(inner.sendMedia).not.toHaveBeenCalled();
    expect(inner.sendMediaFromBase64).not.toHaveBeenCalled();
    expect(inner.sendVoiceNote).not.toHaveBeenCalled();
  });

  it('sends to a listed chat in any of its id forms, including its private id', async () => {
    const { inner, backend } = limited();
    for (const to of [ALLOWED, '4915112345678@c.us', ALLOWED_LID, GROUP]) await backend.sendMessage(to, 'hi');
    expect(inner.sendMessage).toHaveBeenCalledTimes(4);
  });

  it('lists and finds only the listed chats', async () => {
    const { inner, backend } = limited();
    expect((await backend.listChats(20)).map(item => item.id)).toEqual([GROUP, ALLOWED_LID]);
    expect(inner.listChats).toHaveBeenCalledWith(1000, true);
    expect((await backend.listChats(1)).map(item => item.id)).toEqual([GROUP]);
    expect((await backend.searchContacts('49')).map(item => item.id)).toEqual([ALLOWED, ALLOWED_LID]);
  });

  it('reads only the listed chats', async () => {
    const { inner, backend } = limited();
    await expect(backend.getMessages(STRANGER)).rejects.toThrow('WHATSAPP_ALLOWED_CHATS');
    await expect(backend.getChatById(STRANGER_LID)).rejects.toThrow('WHATSAPP_ALLOWED_CHATS');
    await expect(backend.getContactById(STRANGER)).rejects.toThrow('WHATSAPP_ALLOWED_CHATS');
    expect(inner.getMessages).not.toHaveBeenCalled();
    expect(inner.getChatById).not.toHaveBeenCalled();
    expect(inner.getContactById).not.toHaveBeenCalled();
    expect(await backend.getMessages('4915112345678@c.us')).toHaveLength(1);
    expect(await backend.getChatById(GROUP)).toMatchObject({ id: GROUP });
  });

  it('hands out no message, media or reaction from another chat', async () => {
    const { inner, backend } = limited();
    await expect(backend.getMessageById('out-1')).rejects.toThrow('WHATSAPP_ALLOWED_CHATS');
    await expect(backend.downloadMedia('out-1')).rejects.toThrow('WHATSAPP_ALLOWED_CHATS');
    await expect(backend.sendReaction!('out-1', '👍')).rejects.toThrow('WHATSAPP_ALLOWED_CHATS');
    expect(inner.downloadMedia).not.toHaveBeenCalled();
    expect(inner.sendReaction).not.toHaveBeenCalled();
    // A group member outside the list may still write in a listed group.
    expect(await backend.getMessageById('group-1')).toMatchObject({ id: 'group-1' });
    expect(await backend.getMessageById('in-lid')).toMatchObject({ id: 'in-lid' });
    expect(await backend.downloadMedia('in-1')).toMatchObject({ mimetype: 'audio/ogg' });
    expect(await backend.downloadMedia('missing')).toBeNull();
    await expect(backend.sendReaction!('missing', '👍')).rejects.toThrow('not found');
  });

  it('refuses a private id it cannot tie to a listed number', async () => {
    const { inner, backend } = limited();
    inner.chatAliases.mockRejectedValue(new Error('WhatsApp Web did not answer'));
    await expect(backend.getMessages(ALLOWED_LID)).rejects.toThrow('WHATSAPP_ALLOWED_CHATS');
    expect(await backend.getMessages(ALLOWED)).toHaveLength(1);
  });

  it('passes on new messages from listed chats only', async () => {
    const { inner, backend } = limited();
    const seen: string[] = [];
    backend.onMessage!(item => seen.push(item.id));
    for (const listener of inner.listeners) {
      listener(message('a', STRANGER));
      listener(message('b', ALLOWED_LID));
      listener(message('c', GROUP));
    }
    await vi.waitFor(() => expect(seen.sort()).toEqual(['b', 'c']));
  });

  it('says in the status which chats it is limited to and hides abilities it does not know', () => {
    const { backend } = limited();
    expect(backend.getStatus().allowedChats).toEqual([ALLOWED, GROUP]);
    expect(backend.messageEvents).toBeUndefined();
    expect(backend.rejectCall).toBeUndefined();
    expect(backend.backend).toBe('baileys');
  });

  it('never gives out a stored voice-note transcript from another chat', async () => {
    vi.stubEnv('WHATSAPP_TRANSCRIBE_COMMAND', 'fake-stt');
    const { backend } = limited();
    const transcriber = new VoiceTranscriber(backend, vi.fn(async () => new Map()), vi.fn(async () => {}));
    const [outside, inside] = await transcriber.transcribe(['out-1', 'in-lid']);
    expect(outside).toEqual({ message_id: 'out-1', error: expect.stringContaining('WHATSAPP_ALLOWED_CHATS') });
    expect(inside).toEqual({ message_id: 'in-lid', text: 'stored transcript of in-lid', cached: true });
  });
});

describe('tools under a chat limit', () => {
  async function connect() {
    const { inner, backend } = limited();
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    registerChatTools(server, backend);
    registerContactTools(server, backend);
    registerMessageTools(server, backend);
    registerMediaTools(server, backend);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return { inner, client };
  }
  const text = (result: Awaited<ReturnType<Client['callTool']>>) => (result.content as Array<{ text: string }>)[0]!.text;

  it('tells the agent plainly that other chats are off limits', async () => {
    const { inner, client } = await connect();
    const sent = await client.callTool({ name: 'send_message', arguments: { recipient_jid: '4917699999999@c.us', message: 'hi' } });
    expect(sent.isError).toBe(true);
    expect(text(sent)).toContain('WHATSAPP_ALLOWED_CHATS');
    const media = await client.callTool({ name: 'send_media', arguments: { recipient_jid: STRANGER, media_content: 'aGk=', mime_type: 'image/png' } });
    expect(media.isError).toBe(true);
    const direct = await client.callTool({ name: 'get_direct_chat_by_contact_number', arguments: { phone_number: '4917699999999' } });
    expect(direct.isError).toBe(true);
    const context = await client.callTool({ name: 'get_message_context', arguments: { message_id: 'out-1' } });
    expect(context.isError).toBe(true);
    expect(inner.sendMediaFromBase64).not.toHaveBeenCalled();
    expect(inner.getMessages).not.toHaveBeenCalled();

    const chats = JSON.parse(text(await client.callTool({ name: 'list_chats', arguments: {} }))) as SimpleChat[];
    expect(chats.map(item => item.id)).toEqual([GROUP, ALLOWED_LID]);
    const ok = await client.callTool({ name: 'send_message', arguments: { recipient_jid: '4915112345678@c.us', message: 'hi' } });
    expect(ok.isError).toBeFalsy();
  });
});
