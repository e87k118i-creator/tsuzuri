const scope = 'diary.append';
const clientId = 'tsuzuri-chatgpt';
const site = 'https://e87k118i-creator.github.io/tsuzuri/';
const fileHost = 'files.oaiusercontent.com';
const imageLimit = 12 * 1024 * 1024;
const clientVersions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const encoder = new TextEncoder();
const photoSchema = {
  type: 'object',
  properties: {
    download_url: { type: 'string' },
    file_id: { type: 'string' },
    mime_type: { type: 'string' },
    file_name: { type: 'string' },
  },
  required: ['download_url', 'file_id'],
  additionalProperties: false,
};
const oauth = [{ type: 'oauth2', scopes: [scope] }];
export const tool = {
  name: 'append_diary',
  title: 'つづりに日記を追記',
  description: '日記対話で明示された内容を、小見出しと会話に添付された写真付きで本人のつづりに追記する。話題が変わったら別の小見出しで呼ぶ。写真にはユーザーの添付ファイルを渡し、URLや架空のファイルを作らない。既存の日記は読み出さない。',
  inputSchema: {
    type: 'object',
    properties: {
      date: { type: 'string', format: 'date', description: '日記の日付。日付の指定がなければ会話の現地日付。' },
      heading: { type: 'string', minLength: 1, maxLength: 120 },
      body: { type: 'string', minLength: 1, maxLength: 20000, description: 'ユーザーが話した範囲で、一人称の日記本文。' },
      photos: { type: 'array', items: photoSchema, maxItems: 4 },
      captions: { type: 'array', items: { type: 'string', maxLength: 300 }, maxItems: 4, description: '写真と同じ順、同じ件数の説明文。' },
    },
    required: ['date', 'heading', 'body', 'photos', 'captions'],
    additionalProperties: false,
  },
  securitySchemes: oauth,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  _meta: {
    securitySchemes: oauth,
    'openai/fileParams': ['photos'],
    'openai/toolInvocation/invoking': '日記と写真を保存中',
    'openai/toolInvocation/invoked': 'つづりの保存結果を確認',
  },
};

const json = (body, status = 200, headers = {}) => Response.json(body, {
  status, headers: { 'Cache-Control': 'no-store', ...headers },
});

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function hex(bytes) {
  return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
}

async function shaBytes(value) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', typeof value === 'string' ? encoder.encode(value) : value));
}

const digest = async value => hex(await shaBytes(value));
const opaque = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
const bearer = request => request.headers.get('Authorization')?.match(/^Bearer (\S+)$/i)?.[1] ?? '';

function uuidFromSha(value) {
  return [value.slice(0, 8), value.slice(8, 12), '8' + value.slice(13, 16), '8' + value.slice(17, 20), value.slice(20, 32)].join('-');
}

function safeRedirect(value) {
  if (!value || value.length > 300) return false;
  try {
    const url = new URL(value);
    return url.origin === 'https://chatgpt.com' && !url.username && !url.password && !url.search && !url.hash
      && (url.pathname === '/connector_platform_oauth_redirect' || /^\/connector\/oauth\/[A-Za-z0-9_.-]+$/.test(url.pathname));
  } catch {
    return false;
  }
}

function oauthQuery(params, resource) {
  return params.get('client_id') === clientId && params.get('response_type') === 'code'
    && safeRedirect(params.get('redirect_uri')) && params.get('code_challenge_method') === 'S256'
    && /^[A-Za-z0-9_-]{43}$/.test(params.get('code_challenge') ?? '')
    && Boolean(params.get('state')) && params.get('state').length <= 768
    && [null, scope].includes(params.get('scope'))
    && [null, resource].includes(params.get('resource'));
}

function imageType(a) {
  const ascii = (start, size) => String.fromCharCode(...a.subarray(start, start + size));
  if (a[0] === 0xff && a[1] === 0xd8 && a[2] === 0xff) return 'image/jpeg';
  if (hex(a.subarray(0, 8)) === '89504e470d0a1a0a') return 'image/png';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') return 'image/webp';
  if (['GIF87a', 'GIF89a'].includes(ascii(0, 6))) return 'image/gif';
  return null;
}

async function limitedBytes(message, limit, errorMessage) {
  if (!message.body) return new Uint8Array();
  const reader = message.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error(errorMessage);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

async function limitedText(request, limit) {
  return new TextDecoder().decode(await limitedBytes(request, limit, 'Request too large'));
}

async function downloadPhoto(ref, fetcher) {
  if (typeof ref?.file_id !== 'string' || !ref.file_id || typeof ref.download_url !== 'string' || ref.download_url.length > 8000) {
    throw new Error('この会話から写真ファイルを取得できませんでした。写真を添付した状態で再度保存してください。');
  }
  let url;
  try { url = new URL(ref.download_url); } catch { throw new Error('写真の参照が無効です。'); }
  if (url.origin !== 'https://' + fileHost || url.username || url.password || url.hash) {
    throw new Error('ChatGPTから発行された画像URLを受け取れませんでした。');
  }
  const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(15000) }).catch(() => null);
  if (!response?.ok || !response.body) throw new Error('写真を取得できませんでした。再試行してください。');
  if (Number(response.headers.get('Content-Length')) > imageLimit) {
    await response.body.cancel();
    throw new Error('写真は1枚12MBまでです。');
  }
  const bytes = await limitedBytes(response, imageLimit, '写真は1枚12MBまでです。');
  const type = imageType(bytes);
  if (!type) throw new Error('写真はJPEG、PNG、WebP、GIFに対応しています。');
  return { type, bytes, sha: await digest(bytes) };
}

function validEntry(args) {
  if (typeof args?.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(args.date)) return false;
  const date = new Date(args.date + 'T00:00:00Z');
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === args.date
    && typeof args.heading === 'string' && args.heading.trim().length > 0 && args.heading.length <= 120
    && typeof args.body === 'string' && args.body.trim().length > 0 && args.body.length <= 20000
    && Array.isArray(args.photos) && args.photos.length <= 4 && Array.isArray(args.captions)
    && args.photos.length === args.captions.length
    && args.captions.every(caption => typeof caption === 'string' && caption.length <= 300);
}

export function voiceHandler({ projectUrl, adminKey, publicKey, fetcher = fetch }) {
  const root = projectUrl + '/functions/v1/tsuzuri-voice';
  const protectedMetadata = root + '/.well-known/oauth-protected-resource';
  const cors = {
    'Access-Control-Allow-Origin': new URL(site).origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  };
  const adminHeaders = { apikey: adminKey, Authorization: 'Bearer ' + adminKey };
  const challengeHeader = 'Bearer resource_metadata="' + protectedMetadata + '", scope="' + scope + '"';

  async function rpc(suffix, body) {
    const response = await fetcher(projectUrl + '/rest/v1/rpc/tsuzuri_voice_' + suffix, {
      method: 'POST', headers: { ...adminHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error('Diary service request failed');
    return response.status === 204 ? null : response.json();
  }

  async function findUser(request) {
    const token = bearer(request);
    if (!token || token.length > 4000) return null;
    const response = await fetcher(projectUrl + '/auth/v1/user', {
      headers: { apikey: publicKey, Authorization: 'Bearer ' + token },
    });
    if (!response.ok) return null;
    const user = await response.json();
    return user.email_confirmed_at && !user.is_anonymous ? user.id : null;
  }

  async function consent(request, mode) {
    const owner = await findUser(request);
    if (!owner) return json({ error: 'sign_in_required' }, 401, cors);
    if (mode === 'status') return json({ connected: await rpc('status', { p_owner: owner }) }, 200, cors);
    if (mode === 'revoke') {
      await rpc('revoke', { p_owner: owner });
      return json({ connected: false }, 200, cors);
    }
    const input = JSON.parse(await limitedText(request, 6000));
    const values = new URLSearchParams(input);
    if (!oauthQuery(values, root) || !await rpc('is_redirect', { p_uri: values.get('redirect_uri') })) {
      return json({ error: 'invalid_request' }, 400, cors);
    }
    const redirect = new URL(values.get('redirect_uri'));
    redirect.searchParams.set('state', values.get('state'));
    if (input.decision !== 'approve') {
      redirect.searchParams.set('error', 'access_denied');
    } else {
      const code = opaque();
      await rpc('issue', {
        p_owner: owner, p_code: await digest(code), p_redirect: values.get('redirect_uri'),
        p_challenge: values.get('code_challenge'),
      });
      redirect.searchParams.set('code', code);
    }
    return json({ redirect: redirect.href }, 200, cors);
  }

  async function exchange(request) {
    if (!request.headers.get('Content-Type')?.startsWith('application/x-www-form-urlencoded')) {
      return json({ error: 'invalid_request' }, 400);
    }
    const form = new URLSearchParams(await limitedText(request, 6000));
    if (form.get('client_id') !== clientId || ![null, root].includes(form.get('resource'))
      || ![null, scope].includes(form.get('scope'))) return json({ error: 'invalid_client' }, 400);
    const grantType = form.get('grant_type');
    const kind = grantType === 'authorization_code' ? 'code' : grantType === 'refresh_token' ? 'refresh' : null;
    if (!kind) return json({ error: 'unsupported_grant_type' }, 400);
    const verifier = form.get('code_verifier') ?? '';
    const redirect = form.get('redirect_uri');
    if (kind === 'code' && (!safeRedirect(redirect) || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier))) {
      return json({ error: 'invalid_grant' }, 400);
    }
    const previous = form.get(kind === 'code' ? 'code' : 'refresh_token') ?? '';
    if (!/^[A-Za-z0-9_-]{43}$/.test(previous)) return json({ error: 'invalid_grant' }, 400);
    const access = opaque();
    const refresh = opaque();
    const ok = await rpc('exchange', {
      p_old: await digest(previous), p_kind: kind, p_redirect: redirect,
      p_challenge: kind === 'code' ? base64url(await shaBytes(verifier)) : null,
      p_access: await digest(access), p_refresh: await digest(refresh),
    });
    if (!ok) return json({ error: 'invalid_grant' }, 400);
    return json({ access_token: access, token_type: 'Bearer', expires_in: 3600, refresh_token: refresh, scope });
  }

  async function upload(path, photo) {
    const url = projectUrl + '/storage/v1/object/tsuzuri-private/' + path;
    const response = await fetcher(url, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': photo.type, 'Cache-Control': 'no-store', 'x-upsert': 'false' },
      body: photo.bytes,
    });
    if (response.ok) return;
    const existing = await fetcher(projectUrl + '/storage/v1/object/authenticated/tsuzuri-private/' + path, {
      method: 'HEAD', headers: adminHeaders,
    });
    if (!existing.ok) throw new Error('Photo storage failed');
  }

  async function append(args, tokenHash) {
    if (!validEntry(args)) return { isError: true, content: [{ type: 'text', text: '日付・小見出し・本文・添付写真と説明文を確認してください。' }] };
    const photos = [];
    try {
      for (const ref of args.photos) photos.push(await downloadPhoto(ref, fetcher));
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error.message }] };
    }
    const heading = args.heading.trim();
    const body = args.body.trim();
    const key = await digest(JSON.stringify([args.date, heading, body, photos.map(item => item.sha), args.captions]));
    try {
      const section = await rpc('append', {
        p_token: tokenHash, p_date: args.date, p_import_id: uuidFromSha(key), p_heading: heading, p_body: body,
      });
      for (const [order, photo] of photos.entries()) {
        const path = await rpc('reserve', {
          p_token: tokenHash, p_section: section, p_sha: photo.sha, p_caption: args.captions[order], p_order: order,
        });
        await upload(path, photo);
      }
    } catch {
      return { isError: true, content: [{ type: 'text', text: '保存を完了できませんでした。同じ本文と写真で再試行できます。' }] };
    }
    return { content: [{ type: 'text', text: args.date + 'に「' + heading + '」と写真' + photos.length + '枚を保存しました。' }] };
  }

  async function mcp(request) {
    const rpcRequest = JSON.parse(await limitedText(request, 160000));
    const id = rpcRequest?.id ?? null;
    const result = value => json({ jsonrpc: '2.0', id, result: value });
    const error = (code, message) => json({ jsonrpc: '2.0', id, error: { code, message } });
    if (rpcRequest?.jsonrpc !== '2.0') return error(-32600, 'Invalid request');
    if (rpcRequest.id === undefined) return new Response(null, { status: 202 });
    switch (rpcRequest.method) {
      case 'initialize': {
        const requested = rpcRequest.params?.protocolVersion;
        return result({
          protocolVersion: clientVersions.includes(requested) ? requested : clientVersions[0],
          capabilities: { tools: {} }, serverInfo: { name: 'tsuzuri', version: '1.0.0' },
          instructions: '日記として保存する依頼に限り、本文とこの会話に添付された写真を小見出しごとに追記します。保存の成功はツール結果で確認してください。画像がある場合は省略せず、同じ内容の再保存には同じ本文と写真を使ってください。',
        });
      }
      case 'ping': return result({});
      case 'tools/list': return result({ tools: [tool] });
      case 'tools/call': {
        if (rpcRequest.params?.name !== tool.name) return error(-32602, 'Unknown tool');
        const token = bearer(request);
        const hash = /^[A-Za-z0-9_-]{43}$/.test(token) ? await digest(token) : null;
        if (!hash || !await rpc('owner', { p_token: hash })) {
          return result({
            isError: true,
            content: [{ type: 'text', text: '先につづりのアカウントを接続してください。' }],
            _meta: { 'mcp/www_authenticate': [challengeHeader] },
          });
        }
        return result(await append(rpcRequest.params.arguments, hash));
      }
      default: return error(-32601, 'Method not found');
    }
  }

  return async request => {
    const path = new URL(request.url).pathname;
    const leaf = path.replace(/^.*?\/tsuzuri-voice/, '') || '/';
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    // Bound authorization and RPC request bodies before decoding them. Image bytes are fetched separately.
    const length = Number(request.headers.get('Content-Length'));
    if (length > 160000) return json({ error: 'request_too_large' }, 413, cors);
    try {
      if (request.method === 'GET' && leaf.endsWith('/.well-known/oauth-protected-resource')) {
        return json({ resource: root, authorization_servers: [root], scopes_supported: [scope] });
      }
      if (request.method === 'GET' && leaf.endsWith('/.well-known/oauth-authorization-server')) {
        return json({
          issuer: root, authorization_endpoint: root + '/authorize', token_endpoint: root + '/token',
          response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
          token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'],
          scopes_supported: [scope],
        });
      }
      if (request.method === 'GET' && leaf === '/authorize') {
        const params = new URL(request.url).searchParams;
        if (!oauthQuery(params, root) || !await rpc('is_redirect', { p_uri: params.get('redirect_uri') })) {
          return json({ error: 'invalid_request' }, 400);
        }
        const destination = new URL(site);
        for (const key of ['client_id', 'response_type', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource']) {
          if (params.has(key)) destination.searchParams.set(key, params.get(key));
        }
        destination.searchParams.set('voice_connect', '1');
        return new Response(null, { status: 302, headers: { Location: destination.href, 'Cache-Control': 'no-store' } });
      }
      if (request.method === 'POST' && leaf === '/token') return await exchange(request);
      if (request.method === 'POST' && ['/consent', '/status', '/revoke'].includes(leaf)) return await consent(request, leaf.slice(1));
      if (request.method === 'POST' && leaf === '/') return await mcp(request);
      return json({ error: 'not_found' }, leaf === '/' ? 405 : 404);
    } catch {
      return json({ error: 'request_failed' }, 400, cors);
    }
  };
}

if (globalThis.Deno) {
  Deno.serve(voiceHandler({
    projectUrl: Deno.env.get('SUPABASE_URL'),
    adminKey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'),
    publicKey: Deno.env.get('SUPABASE_ANON_KEY'),
  }));
}
