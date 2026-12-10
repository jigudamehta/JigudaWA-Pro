'use strict';
/*
 * JigudaWA+ Pro Interactive Message Engine
 * Built with Baileys proto.Message.InteractiveMessage + generateWAMessageFromContent + relayMessage.
 * Supports:
 *   1. 'buttons': Action Buttons (cta_url, cta_call, cta_copy, quick_reply)
 *   2. 'menu': Single-Select Interactive Menu List
 *   3. 'text': Numbered text options with links
 */

function buttonJson(b, i) {
  const title = String(b.title || ('Option ' + (i + 1))).slice(0, 30);
  const val = String(b.value || '').trim();

  if (b.type === 'url') {
    let url = val;
    if (url && !/^https?:\/\//i.test(url)) url = 'https://' + url;
    return {
      name: 'cta_url',
      buttonParamsJson: JSON.stringify({
        display_text: title,
        url: url || 'https://google.com',
        merchant_url: url || 'https://google.com'
      })
    };
  }

  if (b.type === 'call') {
    /* WhatsApp clients expect an international number. Without the leading
       "+" the recipient client silently drops ONLY the call button (url and
       quick-reply buttons still render), which was the reported symptom. */
    let digits = String(val || '').replace(/\D/g, '');
    if (digits.startsWith('00')) digits = digits.slice(2);
    if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
    if (digits.length === 10) digits = '91' + digits;      // default country code
    return {
      name: 'cta_call',
      buttonParamsJson: JSON.stringify({
        display_text: title,
        phone_number: digits ? '+' + digits : String(val || '')
      })
    };
  }

  if (b.type === 'copy') {
    return {
      name: 'cta_copy',
      buttonParamsJson: JSON.stringify({
        display_text: title,
        copy_code: val || title
      })
    };
  }

  return {
    name: 'quick_reply',
    buttonParamsJson: JSON.stringify({
      display_text: title,
      id: String(b.id || ('btn_' + (i + 1)))
    })
  };
}

function menuButtonJson(o) {
  const sections = [{
    title: String(o.menuTitle || o.footer || 'Select an Option').slice(0, 24),
    rows: (o.buttons || []).map((b, i) => ({
      title: String(b.title || ('Option ' + (i + 1))).slice(0, 24),
      description: String(b.value || b.desc || '').slice(0, 72),
      id: String(b.id || ('row_' + (i + 1))).slice(0, 100)
    }))
  }];
  return {
    name: 'single_select',
    buttonParamsJson: JSON.stringify({
      title: String(o.menuButton || 'View Menu').slice(0, 24),
      sections
    })
  };
}

async function prepareHeader(baileys, sock, o) {
  if (!baileys.proto) return undefined;
  if (o.media && ['image', 'video'].includes(o.media.kind) && typeof baileys.prepareWAMessageMedia === 'function') {
    const key = o.media.kind === 'image' ? 'image' : 'video';
    const prepared = await baileys.prepareWAMessageMedia({ [key]: o.media.buf }, { upload: sock.waUploadToServer });
    return baileys.proto.Message.InteractiveMessage.Header.create(Object.assign({ title: o.headerTitle || '', hasMediaAttachment: true }, prepared));
  }
  if (o.headerTitle) {
    return baileys.proto.Message.InteractiveMessage.Header.create({ title: o.headerTitle, hasMediaAttachment: false });
  }
  return undefined;
}

function nativeNodes(jid) {
  /* Keep only the <biz><interactive type=native_flow> hint. The <bot
     biz_bot=1> node that some snippets add makes current WhatsApp silently
     drop the whole message: the server acks it but never fans it out to the
     recipient's devices. */
  return [{
    tag: 'biz', attrs: {},
    content: [{ tag: 'interactive', attrs: { type: 'native_flow', v: '1' }, content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }] }]
  }];
}

/* Builds and relays one interactive message.
 *
 * History: the payload used to be wrapped in viewOnceMessage. That wrapper
 * makes every other linked device (WhatsApp Web / Desktop) show
 * "This message couldn't load. Open the message on your phone to view it."
 * because a view-once envelope has no viewable media for them. Official
 * clients send InteractiveMessage as a plain top-level message, so that is
 * what we do now. The view-once wrapper is only kept as a fallback for
 * servers that reject the plain form. */
async function relayInteractive(baileys, sock, jid, interactiveMessage) {
  const ctx = { deviceListMetadata: {}, deviceListMetadataVersion: 2 };
  const plain = { messageContextInfo: ctx, interactiveMessage };
  const msg = baileys.generateWAMessageFromContent(jid, plain, { userJid: sock.user && sock.user.id });
  const nodes = nativeNodes(jid);

  try {
    await sock.relayMessage(jid, msg.message, { messageId: msg.key.id, additionalNodes: nodes });
    return msg;
  } catch (err) {
    /* Some builds refuse an interactive message that is not wrapped; retry
       with the legacy envelope before giving up. */
    const wrapped = baileys.generateWAMessageFromContent(jid, {
      viewOnceMessage: { message: { messageContextInfo: ctx, interactiveMessage } }
    }, { userJid: sock.user && sock.user.id });
    await sock.relayMessage(jid, wrapped.message, { messageId: wrapped.key.id, additionalNodes: nodes });
    return wrapped;
  }
}

async function sendNative(baileys, sock, jid, o) {
  if (!baileys || typeof baileys.generateWAMessageFromContent !== 'function' || typeof sock.relayMessage !== 'function') {
    throw new Error('This Baileys version cannot send native buttons');
  }
  const buttons = (o.buttons || []).slice(0, 5).map(buttonJson);
  if (!buttons.length) throw new Error('No buttons provided');

  const proto = baileys.proto;
  const header = await prepareHeader(baileys, sock, o);

  const interactiveMessage = proto.Message.InteractiveMessage.create({
    header: header || undefined,
    body: proto.Message.InteractiveMessage.Body.create({ text: String(o.text || ' ') }),
    footer: o.footer ? proto.Message.InteractiveMessage.Footer.create({ text: String(o.footer) }) : undefined,
    nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({
      buttons,
      messageParamsJson: ''
    })
  });

  return await relayInteractive(baileys, sock, jid, interactiveMessage);
}

async function sendMenu(baileys, sock, jid, o) {
  if (!baileys || typeof baileys.generateWAMessageFromContent !== 'function' || typeof sock.relayMessage !== 'function') {
    throw new Error('This Baileys version cannot send interactive menus');
  }
  const button = menuButtonJson(o);
  const proto = baileys.proto;
  const header = await prepareHeader(baileys, sock, o);

  const interactiveMessage = proto.Message.InteractiveMessage.create({
    header: header || undefined,
    body: proto.Message.InteractiveMessage.Body.create({ text: String(o.text || ' ') }),
    footer: o.footer ? proto.Message.InteractiveMessage.Footer.create({ text: String(o.footer) }) : undefined,
    nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({
      buttons: [button],
      messageParamsJson: ''
    })
  });

  return await relayInteractive(baileys, sock, jid, interactiveMessage);
}

async function sendInteractive(baileys, sock, jid, o) {
  if (o && o.mode === 'menu') {
    return await sendMenu(baileys, sock, jid, o);
  }
  return await sendNative(baileys, sock, jid, o);
}

module.exports = {
  sendNative,
  sendInteractive,
  sendMenu,
  buttonJson,
  menuButtonJson
};
