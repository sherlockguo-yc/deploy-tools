// R2 上传门卫：只接受本账号 GitHub Actions 的 OIDC 通行证，把发布产物写进 ARTIFACTS 桶。
// 仓库里不需要任何密钥；共享配置（账号、路径规则、大小上限）只在这里维护一份。

const ISSUER = 'https://token.actions.githubusercontent.com';
const JWKS_URL = `${ISSUER}/.well-known/jwks`;
const AUDIENCE = 'https://upload.sherlockguo.com';
const OWNER = 'sherlockguo-yc';
const ALLOWED_REFS = new Set(['refs/heads/main', 'refs/heads/master']);
const ALLOWED_EVENTS = new Set(['push', 'workflow_dispatch']);
const MAX_BYTES = 50 * 1024 * 1024;
const CLOCK_SKEW = 60;
// /<项目>/<sha>/<项目>.tar.gz —— 项目名必须等于仓库名的小写形式
const PATH_PATTERN = /^\/([a-z0-9][a-z0-9-]*)\/([0-9a-f]{7,40})\/([a-z0-9][a-z0-9._-]*\.tar\.gz)$/;

const jwks = { keys: new Map(), expires: 0 };

const json = (body, status) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});

function decodeSegment(segment) {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  return atob(normalized + '='.repeat((4 - normalized.length % 4) % 4));
}

function decodeJson(segment) {
  return JSON.parse(decodeSegment(segment));
}

function decodeBytes(segment) {
  const binary = decodeSegment(segment);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function getKey(kid) {
  const now = Date.now();
  if (now > jwks.expires || !jwks.keys.has(kid)) {
    const response = await fetch(JWKS_URL, { headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(`jwks ${response.status}`);
    const data = await response.json();
    jwks.keys = new Map((data.keys ?? []).map(key => [key.kid, key]));
    jwks.expires = now + 10 * 60 * 1000;
  }
  const key = jwks.keys.get(kid);
  if (!key) throw new Error('unknown kid');
  return crypto.subtle.importKey('jwk', key, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
}

/** 校验 GitHub OIDC JWT 并返回 claims；任何不通过都抛错。 */
export async function verifyToken(token) {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('malformed token');
  const header = decodeJson(parts[0]);
  if (header.alg !== 'RS256' || !header.kid) throw new Error('unsupported token');
  const key = await getKey(header.kid);
  const data = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, decodeBytes(parts[2]), data);
  if (!valid) throw new Error('bad signature');

  const claims = decodeJson(parts[1]);
  const now = Math.floor(Date.now() / 1000);
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== ISSUER) throw new Error('bad issuer');
  if (!audience.includes(AUDIENCE)) throw new Error('bad audience');
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW < now) throw new Error('expired');
  if (typeof claims.nbf === 'number' && claims.nbf - CLOCK_SKEW > now) throw new Error('not yet valid');
  return claims;
}

export default {
  async fetch(request, env) {
    if (request.method !== 'PUT') return json({ error: 'method not allowed' }, 405);
    const match = PATH_PATTERN.exec(new URL(request.url).pathname);
    if (!match) return json({ error: 'bad path' }, 400);
    const [, project, sha, artifact] = match;

    const authorization = request.headers.get('authorization') ?? '';
    if (!authorization.startsWith('Bearer ')) return json({ error: 'missing token' }, 401);
    let claims;
    try {
      claims = await verifyToken(authorization.slice(7));
    } catch (error) {
      return json({ error: 'invalid token', detail: error.message }, 401);
    }

    if (claims.repository_owner !== OWNER) return json({ error: 'owner not allowed' }, 403);
    if (!ALLOWED_REFS.has(claims.ref)) return json({ error: 'ref not allowed' }, 403);
    if (!ALLOWED_EVENTS.has(claims.event_name)) return json({ error: 'event not allowed' }, 403);
    const repository = String(claims.repository ?? '');
    const repositoryName = repository.split('/')[1] ?? '';
    if (repositoryName.toLowerCase() !== project) return json({ error: 'project mismatch' }, 403);
    if (artifact !== `${project}.tar.gz`) return json({ error: 'artifact mismatch' }, 400);

    const declared = Number(request.headers.get('content-length') ?? 0);
    if (declared > MAX_BYTES) return json({ error: 'too large' }, 413);
    const body = await request.arrayBuffer();
    if (body.byteLength === 0) return json({ error: 'empty body' }, 400);
    if (body.byteLength > MAX_BYTES) return json({ error: 'too large' }, 413);

    const key = `${project}/${sha}/${artifact}`;
    await env.ARTIFACTS.put(key, body, { httpMetadata: { contentType: 'application/gzip' } });
    console.log('artifact uploaded', JSON.stringify({ key, bytes: body.byteLength, repository, ref: claims.ref, run_id: claims.run_id }));
    return json({ ok: true, key, bytes: body.byteLength }, 200);
  }
};
