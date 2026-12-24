import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/** The next answers, in order. A question without one gets an error. */
export type Reply = { status: number } | { answer: unknown };

export type FakeGroq = { url: string; replies: Reply[]; asked: { model: string; facts: any }[]; close: () => void };

/** Stands in for the AI service and answers whatever the test wants. */
export async function startFakeGroq(): Promise<FakeGroq> {
  const fake: FakeGroq = { url: '', replies: [], asked: [], close: () => server.close() };
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const speech = request.url!.endsWith('/audio/transcriptions');
    if (speech) {
      const form = await new Response(body, { headers: { 'content-type': request.headers['content-type']! } }).formData();
      const file = form.get('file') as File;
      fake.asked.push({ model: String(form.get('model')), facts: { file: file.name, sound: await file.text() } });
    } else {
      const { model, messages } = JSON.parse(body.toString());
      fake.asked.push({ model, facts: JSON.parse(messages[1].content) });
    }
    const reply = fake.replies.shift() ?? { status: 503 };
    const status = 'status' in reply ? reply.status : 200;
    response.writeHead(status, { 'content-type': 'application/json', 'retry-after': '1' });
    if (speech && 'answer' in reply) return response.end(JSON.stringify(reply.answer));
    response.end(JSON.stringify('answer' in reply ? { choices: [{ message: { content: JSON.stringify(reply.answer) } }] } : { error: { message: 'no' } }));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}
