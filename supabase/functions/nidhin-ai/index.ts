
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

const response = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers });

type Provider = "openai" | "gemini";
type Message = {
  role: "user" | "assistant";
  content: string;
};

async function askOpenAI(
  message: string,
  history: Message[],
  instructions: string,
  webSearch: boolean
) {
  const key = Deno.env.get("OPENAI_API_KEY");
  if (!key) throw new Error("OpenAI key missing");

  const model = Deno.env.get("OPENAI_MODEL");
  if (!model) throw new Error("OPENAI_MODEL is not configured");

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
  if (!text.trim()) throw new Error("Empty OpenAI response");

  return { text, model };
}

async function askGemini(
  message: string,
  history: Message[],
  instructions: string,
  webSearch: boolean
) {
  const key = Deno.env.get("GEMINI_API_KEY");
  if (!key) throw new Error("Gemini key missing");

  const model = Deno.env.get("GEMINI_MODEL");
  if (!model) throw new Error("GEMINI_MODEL is not configured");

  const contents = [
    ...history.slice(-10).map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    })),
    { role: "user", parts: [{ text: message }] },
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
      headers: { "Content-Type": "application/json" },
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

  if (!text.trim()) throw new Error("Empty Gemini response");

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
    const token = (
      req.headers.get("Authorization") || ""
    ).replace(/^Bearer\s+/i, "");

    if (!token) {
      return response({ error: "Please sign in" }, 401);
    }

    const url = Deno.env.get("SUPABASE_URL");
    const anon =
      Deno.env.get("SUPABASE_ANON_KEY") ||
      Deno.env.get("SUPABASE_PUBLISHABLE_KEY");

    if (!url || !anon) {
      return response({ error: "Supabase configuration missing" }, 500);
    }

    const db = createClient(url, anon, {
      global: {
        headers: { Authorization: `Bearer ${token}` },
      },
    });

    const {
      data: { user },
      error: authError,
    } = await db.auth.getUser(token);

    if (authError || !user) {
      return response({ error: "Invalid login session" }, 401);
    }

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

    const requested = ["openai", "gemini"].includes(body.provider)
      ? body.provider as Provider
      : "auto";

    const configured = (
      Deno.env.get("AI_PROVIDER_ORDER") || "openai,gemini"
    )
      .split(",")
      .map((p) => p.trim().toLowerCase())
      .filter((p): p is Provider =>
        p === "openai" || p === "gemini"
      );

    const order: Provider[] = requested === "auto"
      ? [...new Set(configured)]
      : [requested, ...configured.filter((p) => p !== requested)];

    const { data: memories } = await db
      .from("ai_memories")
      .select("memory")
      .eq("user_id", user.id)
      .limit(12);

    const memoryText = (memories || [])
      .map((m: any) => `- ${m.memory}`)
      .join("\n");

    const instructions =
      "You are Nidhin AI, a helpful and honest assistant. " +
      "Reply in the user's language, including Malayalam or English. " +
      "Give clear and practical answers. Never claim an action succeeded " +
      "unless confirmed. Never ask for passwords or API keys.\n" +
      "User memories:\n" + (memoryText || "None");

    let result: { text: string; model: string } | null = null;
    let usedProvider: Provider | null = null;

    for (const provider of order) {
      try {
        result = provider === "openai"
          ? await askOpenAI(
              message, history, instructions, body.web_search === true
            )
          : await askGemini(
              message, history, instructions, body.web_search === true
            );

        usedProvider = provider;
        break;
      } catch (error) {
        console.warn(
          `${provider} failed; trying next provider`,
          error instanceof Error ? error.message : "Unknown error"
        );
      }
    }

    if (!result || !usedProvider) {
      return response({
        error: "All AI providers failed. Check API keys and model settings.",
      }, 502);
    }

    let conversationId = body.conversation_id || null;

    if (conversationId) {
      const { data: owned } = await db
        .from("ai_conversations")
        .select("id")
        .eq("id", conversationId)
        .eq("user_id", user.id)
        .maybeSingle();

      if (!owned) conversationId = null;
    }

    if (!conversationId) {
      const { data, error } = await db
        .from("ai_conversations")
        .insert({
          user_id: user.id,
          title: message.slice(0, 70),
        })
        .select("id")
        .single();

      if (error) throw error;
      conversationId = data.id;
    }

    const { error: saveError } = await db
      .from("ai_messages")
      .insert([
        {
          conversation_id: conversationId,
          user_id: user.id,
          role: "user",
          content: message,
        },
        {
          conversation_id: conversationId,
          user_id: user.id,
          role: "assistant",
          content: result.text,
        },
      ]);

    if (saveError) {
      console.error("Chat history save failed", saveError);
    }

    return response({
      reply: result.text,
      conversation_id: conversationId,
      provider: usedProvider,
      model: result.model,
      fallback_used:
        requested !== "auto" && requested !== usedProvider,
    });
  } catch (error) {
    console.error("Nidhin AI error", error);

    return response({
      error: error instanceof Error
        ? error.message
        : "Unexpected server error",
    }, 500);
  }
});
