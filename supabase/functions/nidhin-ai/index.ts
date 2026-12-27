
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

function response(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers,
  });
}

function getHistory(value: unknown): Message[] {
  if (!Array.isArray(value)) return [];

  return value
    .filter(
      (item: any) =>
        (item?.role === "user" || item?.role === "assistant") &&
        typeof item?.content === "string" &&
        item.content.trim().length > 0
    )
    .slice(-10)
    .map((item: any) => ({
      role: item.role,
      content: item.content.slice(0, 6000),
    }));
}

async function askOpenAI(
  message: string,
  history: Message[],
  instructions: string,
  webSearch: boolean
) {
  const key = Deno.env.get("OPENAI_API_KEY");
  const model = Deno.env.get("OPENAI_MODEL");

  if (!key) throw new Error("OPENAI_API_KEY is missing");
  if (!model) throw new Error("OPENAI_MODEL is missing");

  const payload: Record<string, unknown> = {
    model,
    instructions,
    input: [
      ...history.map((item) => ({
        role: item.role,
        content: item.content,
      })),
      {
        role: "user",
        content: message,
      },
    ],
    max_output_tokens: 1400,
  };

  if (webSearch) {
    payload.tools = [{ type: "web_search" }];
  }

  const res = await fetch(
    "https://api.openai.com/v1/responses",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    }
  );

  const data = await res.json();

  if (!res.ok) {
    throw new Error(
      data?.error?.message || `OpenAI error ${res.status}`
    );
  }

  const text = data.output_text || "";

  if (!text.trim()) {
    throw new Error("OpenAI returned an empty response");
  }

  return {
    text,
    model,
  };
}

async function askGemini(
  message: string,
  history: Message[],
  instructions: string,
  webSearch: boolean
) {
  const key = Deno.env.get("GEMINI_API_KEY");
  const model = Deno.env.get("GEMINI_MODEL");

  if (!key) throw new Error("GEMINI_API_KEY is missing");
  if (!model) throw new Error("GEMINI_MODEL is missing");

  const contents = [
    ...history.map((item) => ({
      role: item.role === "assistant" ? "model" : "user",
      parts: [{ text: item.content }],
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

  const text = (
    data?.candidates?.[0]?.content?.parts || []
  )
    .map((part: any) => part.text || "")
    .join("");

  if (!text.trim()) {
    throw new Error("Gemini returned an empty response");
  }

  return {
    text,
    model,
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers });
  }

  if (req.method !== "POST") {
    return response(
      { error: "Method not allowed" },
      405
    );
  }

  try {
    const body = await req.json();

    const message = body?.message;

    if (
      typeof message !== "string" ||
      !message.trim() ||
      message.length > 12000
    ) {
      return response(
        { error: "Please enter a valid message." },
        400
      );
    }

    const history = getHistory(body.history);

    const requested: Provider | "auto" =
      body.provider === "openai" ||
      body.provider === "gemini"
        ? body.provider
        : "auto";

    const configured = (
      Deno.env.get("AI_PROVIDER_ORDER") ||
      "openai,gemini"
    )
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(
        (item): item is Provider =>
          item === "openai" || item === "gemini"
      );

    const order: Provider[] =
      requested === "auto"
        ? [...new Set(configured)]
        : [
            requested,
            ...configured.filter(
              (item) => item !== requested
            ),
          ];

    if (order.length === 0) {
      return response(
        { error: "No AI provider is configured." },
        500
      );
    }

    const instructions =
      "You are Nidhin AI, a helpful and honest AI assistant. " +
      "Reply in the language used by the user, including Malayalam " +
      "and English. Give clear, practical and accurate answers. " +
      "Use simple language when appropriate. " +
      "Never claim that an action was completed unless it was confirmed. " +
      "Never ask users to reveal passwords, API keys or private credentials. " +
      "If you do not know something, say so honestly.";

    let result: {
      text: string;
      model: string;
    } | null = null;

    let usedProvider: Provider | null = null;
    const errors: string[] = [];

    for (const provider of order) {
      try {
        if (provider === "openai") {
          result = await askOpenAI(
            message,
            history,
            instructions,
            body.web_search === true
          );
        } else {
          result = await askGemini(
            message,
            history,
            instructions,
            body.web_search === true
          );
        }

        usedProvider = provider;
        break;
      } catch (error) {
        const reason =
          error instanceof Error
            ? error.message
            : "Unknown provider error";

        console.error(`${provider} failed:`, reason);
        errors.push(`${provider}: ${reason}`);
      }
    }

    if (!result || !usedProvider) {
      return response(
        {
          error:
            "All AI providers failed. Please check your API keys, model names and provider settings.",
        },
        502
      );
    }

    return response({
      success: true,
      reply: result.text,
      provider: usedProvider,
      model: result.model,
      fallback_used:
        requested !== "auto" &&
        requested !== usedProvider,
    });
  } catch (error) {
    console.error("Nidhin AI error:", error);

    return response(
      {
        error:
          error instanceof Error
            ? error.message
            : "Unexpected server error",
      },
      500
    );
  }
});
