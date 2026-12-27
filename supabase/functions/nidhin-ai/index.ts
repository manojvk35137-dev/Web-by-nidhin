
type Provider = "openai" | "gemini";

type Message = {
  role: "user" | "assistant";
  content: string;
};

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

const response = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers });

async function askOpenAI(
  message: string,
  history: Message[],
  instructions: string,
  webSearch: boolean
) {
  const key = Deno.env.get("OPENAI_API_KEY");
  const model = Deno.env.get("OPENAI_MODEL");

  if (!key || !model) {
    throw new Error("OpenAI configuration missing");
  }

  const payload: Record<string, unknown> = {
    model,
    instructions,
    input: [
      ...history.slice(-10).map((m) => ({
        role: m.role,
        content: m.content,
      })),
      { role: "user", content: message },
    ],
    max_output_tokens: 1400,
  };

  if (webSearch) {
    payload.tools = [{ type: "web_search" }];
  }

  const res = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  const data = await res.json();

  if (!res.ok) {
    throw new Error(
      data?.error?.message || `OpenAI error ${res.status}`
    );
  }

  const text = data.output_text || "";

  if (!text.trim()) {
    throw new Error("Empty OpenAI response");
  }

  return { text, model };
}

async function askGemini(
  message: string,
  history: Message[],
  instructions: string,
  webSearch: boolean
) {
  const key = Deno.env.get("GEMINI_API_KEY");
  const model = Deno.env.get("GEMINI_MODEL");

  if (!key || !model) {
    throw new Error("Gemini configuration missing");
  }

  const contents = [
    ...history.slice(-10).map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    })),
    {
      role: "user",
      parts: [{ text: message }],
    },
  ];

  const payload: Record<string, unknown> = {
    systemInstruction: {
      parts: [{ text: instructions }],
    },
    contents,
    generationConfig: {
      maxOutputTokens: 1400,
    },
  };

  if (webSearch) {
    payload.tools = [{ google_search: {} }];
  }

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    }
  );

  const data = await res.json();

  if (!res.ok) {
    throw new Error(
      data?.error?.message || `Gemini error ${res.status}`
    );
  }

  const text = (data?.candidates?.[0]?.content?.parts || [])
    .map((p: any) => p.text || "")
    .join("");

  if (!text.trim()) {
    throw new Error("Empty Gemini response");
  }

  return { text, model };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers });
  }

  if (req.method !== "POST") {
    return response({ error: "Method not allowed" }, 405);
  }

  try {
    const body = await req.json();
    const message = body?.message;

    if (
      typeof message !== "string" ||
      !message.trim() ||
      message.length > 12000
    ) {
      return response({ error: "Invalid message" }, 400);
    }

    const history: Message[] = Array.isArray(body.history)
      ? body.history
          .filter(
            (m: any) =>
              ["user", "assistant"].includes(m?.role) &&
              typeof m?.content === "string"
          )
          .slice(-10)
          .map((m: any) => ({
            role: m.role,
            content: m.content.slice(0, 6000),
          }))
      : [];

    const requested: Provider | "auto" =
      ["openai", "gemini"].includes(body.provider)
        ? body.provider
        : "auto";

    const configured = (
      Deno.env.get("AI_PROVIDER_ORDER") || "openai,gemini"
    )
      .split(",")
      .map((p) => p.trim().toLowerCase())
      .filter(
        (p): p is Provider =>
          p === "openai" || p === "gemini"
      );

    const order: Provider[] = requested === "auto"
      ? [...new Set(configured)]
      : [
          requested,
          ...configured.filter((p) => p !== requested),
        ];

    if (order.length === 0) {
      return response(
        { error: "No AI provider is configured" },
        500
      );
    }

    const instructions =
      "You are Nidhin AI, a helpful and honest AI assistant. " +
      "Reply in the user's language, including Malayalam or English. " +
      "Give clear, practical and accurate answers. " +
      "Never claim an action succeeded unless confirmed. " +
      "Never ask users for passwords or API keys. " +
      "You support normal chat and voice conversations. " +
      "Keep answers easy to understand.";

    let result: { text: string; model: string } | null = null;
    let usedProvider: Provider | null = null;

    for (const provider of order) {
      try {
        result = provider === "openai"
          ? await askOpenAI(
              message,
              history,
              instructions,
              body.web_search === true
            )
          : await askGemini(
              message,
              history,
              instructions,
              body.web_search === true
            );

        usedProvider = provider;
        break;
      } catch (error) {
        console.warn(
          `${provider} failed`,
          error instanceof Error
            ? error.message
            : "Unknown error"
        );
      }
    }

    if (!result || !usedProvider) {
      return response(
        {
          error:
            "All AI providers failed. Check API keys and model settings.",
        },
        502
      );
    }

    return response({
      reply: result.text,
      provider: usedProvider,
      model: result.model,
      fallback_used:
        requested !== "auto" &&
        requested !== usedProvider,
    });
  } catch (error) {
    console.error("Nidhin AI error", error);

    return response(
      {
        error: error instanceof Error
          ? error.message
          : "Unexpected server error",
      },
      500
    );
  }
});
