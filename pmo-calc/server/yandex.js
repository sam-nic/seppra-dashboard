import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { run, planfixClient } from './handler.js';

export async function handler(event) {
  const body = event?.httpMethod ? JSON.parse((event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString() : event.body) || '{}') : event;
  const out = await run(body, { env: process.env, planfix: planfixClient(process.env.PLANFIX_TOKEN), template: readFileSync(join(__dirname, 'template.xlsx')) });
  if (!event?.httpMethod) return out;
  return { statusCode: 200, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }, body: JSON.stringify(out) };
}
