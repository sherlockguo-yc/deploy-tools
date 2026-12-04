// 本地验证 Worker 的验签与路径规则（不需要 Cloudflare）：用自签 RSA 密钥伪造 GitHub OIDC JWT，
// 并把 fetch 打到 GitHub JWKS 的请求换成这张公钥。运行：node worker/test/verify.test.mjs
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import worker, { verifyToken } from '../src/index.js';

const ISSUER = 'https://token.actions.githubusercontent.com';
const AUDIENCE = 'https://upload.sherlockguo.com';
const PATH = '/wefood/abc1234/wefood.tar.gz';

const { publicKey, privateKey } = await webcrypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify']
);
const jwk = await webcrypto.subtle.exportKey('jwk', publicKey);
const KID = `kid-${Date.now()}`;
jwk.kid = KID;

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const sign = async (claims, header = { alg: 'RS256', typ: 'JWT', kid: KID }) => {
  const data = `${encode(header)}.${encode(claims)}`;
  const signature = await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(data));
  return `${data}.${Buffer.from(new Uint8Array(signature)).toString('base64url')}`;
};

const now = Math.floor(Date.now() / 1000);
const claims = (patch = {}) => ({
  iss: ISSUER,
  aud: AUDIENCE,
  exp: now + 300,
  nbf: now - 5,
  iat: now,
  repository: 'sherlockguo-yc/WeFood',
  repository_owner: 'sherlockguo-yc',
  ref: 'refs/heads/main',
  event_name: 'push',
  run_id: '42',
  ...patch
});

globalThis.fetch = async (url) => {
  if (String(url).includes('.well-known/jwks')) {
    return new Response(JSON.stringify({ keys: [jwk] }), { headers: { 'content-type': 'application/json' } });
  }
  throw new Error(`unexpected fetch ${url}`);
};

const writes = [];
const env = { ARTIFACTS: { put: async (key, body) => { writes.push({ key, bytes: body.byteLength }); } } };
const put = (path, token, body = 'payload') => worker.fetch(
  new Request(`https://upload.sherlockguo.com${path}`, {
    method: 'PUT',
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body
  }),
  env
);
const status = async (response) => ({ status: response.status, body: await response.json() });

const results = [];
const check = async (name, run, expected) => {
  const actual = await run();
  assert.deepEqual(actual, expected, `${name}: ${JSON.stringify(actual)}`);
  results.push(name);
};

const valid = await sign(claims());

await check('合法令牌写入 R2', async () => {
  writes.length = 0;
  const response = await put(PATH, valid);
  assert.equal(response.status, 200);
  assert.deepEqual(writes, [{ key: 'wefood/abc1234/wefood.tar.gz', bytes: 7 }]);
  return { status: response.status, key: (await response.json()).key };
}, { status: 200, key: 'wefood/abc1234/wefood.tar.gz' });

await check('verifyToken 返回 claims', async () => (await verifyToken(valid)).repository, 'sherlockguo-yc/WeFood');
await check('缺少令牌', async () => (await status(await put(PATH))).status, 401);
await check('签名被篡改', async () => {
  const [header, , signature] = valid.split('.');
  const tampered = `${header}.${encode(claims({ repository_owner: 'attacker' }))}.${signature}`;
  return (await status(await put(PATH, tampered))).status;
}, 401);
await check('未知 kid', async () => (await status(await put(PATH, await sign(claims(), { alg: 'RS256', kid: 'nope' })))).status, 401);
await check('非 RS256', async () => (await status(await put(PATH, await sign(claims(), { alg: 'HS256', kid: KID })))).status, 401);
await check('audience 不匹配', async () => (await status(await put(PATH, await sign(claims({ aud: 'https://evil.example' }))))).status, 401);
await check('issuer 不匹配', async () => (await status(await put(PATH, await sign(claims({ iss: 'https://evil.example' }))))).status, 401);
await check('已过期', async () => (await status(await put(PATH, await sign(claims({ exp: now - 600 }))))).status, 401);
await check('尚未生效', async () => (await status(await put(PATH, await sign(claims({ nbf: now + 600 }))))).status, 401);
await check('账号不匹配', async () => (await status(await put(PATH, await sign(claims({ repository_owner: 'someone-else' }))))).status, 403);
await check('分支不匹配', async () => (await status(await put(PATH, await sign(claims({ ref: 'refs/heads/feature' }))))).status, 403);
await check('事件不匹配', async () => (await status(await put(PATH, await sign(claims({ event_name: 'pull_request' }))))).status, 403);
await check('跨项目写入', async () => (await status(await put('/wemusic/abc1234/wemusic.tar.gz', valid))).status, 403);
await check('产物名不匹配', async () => (await status(await put('/wefood/abc1234/other.tar.gz', valid))).status, 400);
await check('非法路径', async () => (await status(await put('/wefood/../etc/passwd', valid))).status, 400);
await check('非 PUT', async () => (await status(await worker.fetch(new Request('https://upload.sherlockguo.com/wefood/abc1234/wefood.tar.gz'), env))).status, 405);
await check('空包', async () => (await status(await put(PATH, valid, new Uint8Array(0)))).status, 400);
await check('超过大小上限', async () => (await status(await put(PATH, valid, new Uint8Array(51 * 1024 * 1024)))).status, 413);

console.log(`通过 ${results.length} 项：`);
for (const name of results) console.log(`  ✓ ${name}`);
