import { env } from '../../config/env.js';
import { toolClassifyDelay, toolGetOrder, toolGetOrderEvents, type DelayReason } from './tools.js';

export interface SupportAnswer {
  answer: string;
  order_id: string | null;
  order_status: string | null;
  payment_status: string | null;
  eta_seconds: number | null;
  delay_classification: DelayReason;
  tool_calls: Array<{ name: string; args: Record<string, unknown> }>;
  provider: 'gemini' | 'deterministic_fallback';
  grounded: true;
}

const GEMINI_TOOLS = [
  {
    functionDeclarations: [
      {
        name: 'get_order',
        description: 'Fetch live order status, payment status, ETA, and rider online state from the database.',
        parameters: {
          type: 'OBJECT',
          properties: { order_id: { type: 'STRING', description: 'UUID of the order' } },
          required: ['order_id'],
        },
      },
      {
        name: 'get_order_events',
        description: 'Fetch the chronological status audit trail for an order.',
        parameters: {
          type: 'OBJECT',
          properties: { order_id: { type: 'STRING', description: 'UUID of the order' } },
          required: ['order_id'],
        },
      },
      {
        name: 'classify_delay',
        description: 'Classify why an order is delayed based on live state and timestamps.',
        parameters: {
          type: 'OBJECT',
          properties: { order_id: { type: 'STRING', description: 'UUID of the order' } },
          required: ['order_id'],
        },
      },
    ],
  },
];

async function executeTool(name: string, args: Record<string, unknown>) {
  const orderId = String(args.order_id ?? '');
  if (name === 'get_order') return toolGetOrder(orderId);
  if (name === 'get_order_events') return toolGetOrderEvents(orderId);
  if (name === 'classify_delay') return toolClassifyDelay(orderId);
  return { error: `Unknown tool: ${name}` };
}

function buildDeterministicAnswer(
  order: Awaited<ReturnType<typeof toolGetOrder>>,
  delay: Awaited<ReturnType<typeof toolClassifyDelay>>,
): string {
  if (!order.found) {
    return `I couldn't find order ${order.order_id} in our system. Please double-check the order ID.`;
  }
  const etaMin = order.eta_seconds != null ? Math.max(1, Math.round(Number(order.eta_seconds) / 60)) : null;
  const parts = [
    `Order ${String(order.id).slice(0, 8)} is currently ${order.status} (payment: ${order.payment_status}).`,
  ];
  if (order.status === 'DELIVERED') {
    parts.push('It has been delivered.');
  } else if (order.status === 'CANCELLED') {
    parts.push(delay.explanation);
  } else {
    if (etaMin != null) parts.push(`Estimated arrival: ~${etaMin} min.`);
    if (delay.delay_reason !== 'NONE') {
      parts.push(`Delay reason (${delay.delay_reason}): ${delay.explanation}`);
    } else {
      parts.push('No delays detected.');
    }
  }
  return parts.join(' ');
}

/**
 * Grounded AI support agent using Gemini function calling (REST API, zero SDK bloat).
 * Always fetches real data via tools, never invents a status, and falls back cleanly
 * to deterministic synthesis if GEMINI_API_KEY is unset or unavailable.
 */
export async function answerSupportQuestion(
  question: string,
  orderId: string,
): Promise<SupportAnswer> {
  const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

  // Always ground directly in real order + delay classification data first
  const [order, delay] = await Promise.all([
    toolGetOrder(orderId),
    toolClassifyDelay(orderId),
  ]);
  toolCalls.push(
    { name: 'get_order', args: { order_id: orderId } },
    { name: 'classify_delay', args: { order_id: orderId } },
  );

  if (!order.found) {
    return {
      answer: `I couldn't find order ${orderId}. Please check the order ID and try again.`,
      order_id: orderId,
      order_status: null,
      payment_status: null,
      eta_seconds: null,
      delay_classification: 'NONE',
      tool_calls: toolCalls,
      provider: 'deterministic_fallback',
      grounded: true,
    };
  }

  // Try Gemini API tool-calling loop when API key is configured
  if (env.GEMINI_API_KEY) {
    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${env.GEMINI_MODEL}:generateContent?key=${env.GEMINI_API_KEY}`;
      const systemText =
        'You are Tomato Live AI Support. Answer strictly from the provided tool outputs. ' +
        'NEVER invent, guess, or alter an order status, ETA, or delay reason. Keep answers concise (2-3 sentences).';

      const firstRes = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemText }] },
          contents: [
            {
              role: 'user',
              parts: [{ text: `Order ID: ${orderId}\nCustomer question: ${question}` }],
            },
          ],
          tools: GEMINI_TOOLS,
          generationConfig: { temperature: 0.1, maxOutputTokens: 200 },
        }),
      });

      if (firstRes.ok) {
        const firstJson = (await firstRes.json()) as {
          candidates?: Array<{
            content?: {
              parts?: Array<{
                text?: string;
                functionCall?: { name: string; args?: Record<string, unknown> };
              }>;
            };
          }>;
        };
        const parts = firstJson.candidates?.[0]?.content?.parts ?? [];
        const fnCalls = parts.filter((p) => p.functionCall).map((p) => p.functionCall!);

        if (fnCalls.length > 0) {
          const functionResponses = [];
          for (const call of fnCalls) {
            const args = call.args ?? { order_id: orderId };
            const output = await executeTool(call.name, args);
            toolCalls.push({ name: call.name, args });
            functionResponses.push({
              functionResponse: { name: call.name, response: { result: output } },
            });
          }

          const secondRes = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: systemText }] },
              contents: [
                { role: 'user', parts: [{ text: `Order ID: ${orderId}\nCustomer question: ${question}` }] },
                { role: 'model', parts },
                { role: 'user', parts: functionResponses },
              ],
              tools: GEMINI_TOOLS,
              generationConfig: { temperature: 0.1, maxOutputTokens: 200 },
            }),
          });

          if (secondRes.ok) {
            const secondJson = (await secondRes.json()) as {
              candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
            };
            const text = secondJson.candidates?.[0]?.content?.parts
              ?.map((p) => p.text ?? '')
              .join('')
              .trim();
            if (text) {
              return {
                answer: text,
                order_id: orderId,
                order_status: String(order.status),
                payment_status: String(order.payment_status),
                eta_seconds: order.eta_seconds != null ? Number(order.eta_seconds) : null,
                delay_classification: delay.delay_reason,
                tool_calls: toolCalls,
                provider: 'gemini',
                grounded: true,
              };
            }
          }
        }
      }
    } catch {
      // Gracefully fall back to deterministic grounded synthesis below
    }
  }

  return {
    answer: buildDeterministicAnswer(order, delay),
    order_id: orderId,
    order_status: String(order.status),
    payment_status: String(order.payment_status),
    eta_seconds: order.eta_seconds != null ? Number(order.eta_seconds) : null,
    delay_classification: delay.delay_reason,
    tool_calls: toolCalls,
    provider: 'deterministic_fallback',
    grounded: true,
  };
}
