export type AssistantMessage = { role: "user" | "assistant"; content: string };

function textFromGemini(payload: any) {
  return payload?.candidates?.[0]?.content?.parts?.map((part: any) => part?.text ?? "").join("").trim() || "לא התקבלה תשובה מהעוזר.";
}

export async function askAdminAssistant(message: string, history: AssistantMessage[]) {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new Error("עוזר ה־AI אינו מוגדר ב־Render: חסר GEMINI_API_KEY.");
  const configured = process.env.GEMINI_MODEL?.trim();
  const models = Array.from(new Set([configured, "gemini-2.5-flash", "gemini-2.0-flash"].filter((value): value is string => Boolean(value))));
  const contents = [...history.slice(-12), { role: "user", content: message }].map((item) => ({
    role: item.role === "assistant" ? "model" : "user",
    parts: [{ text: item.content.slice(0, 8000) }],
  }));
  let lastError = "Gemini לא זמין כרגע.";
  for (const model of models) {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: "אתה עוזר מנהל בעברית למערכת חיפוש. ענה בקצרה ובדיוק. בשלב זה אתה מסביר ומנתח את מצב המערכת; אל תבצע מחיקות, שינויי הרשאות או שינויי הגדרות בלי אישור מפורש של המנהל. אל תבקש סודות, סיסמאות או מפתחות API. אם המשתמש מבקש פעולה, הסבר מה צריך לבצע ואשר את ההשלכות." }] },
        contents,
        generationConfig: { temperature: 0.2, maxOutputTokens: 700 },
      }),
    });
    const payload = await response.json();
    if (response.ok) return { answer: textFromGemini(payload), model };
    lastError = payload?.error?.message || lastError;
    if (![400, 404].includes(response.status)) break;
  }
  throw new Error(`עוזר ה־AI לא הצליח להתחבר. בדוק ב־Render את GEMINI_API_KEY ואת GEMINI_MODEL. פרטי הספק: ${lastError}`);
}
