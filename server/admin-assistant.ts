export type AssistantMessage = { role: "user" | "assistant"; content: string };

function textFromGemini(payload: any) {
  return payload?.candidates?.[0]?.content?.parts?.map((part: any) => part?.text ?? "").join("").trim() || "לא התקבלה תשובה מהעוזר.";
}

export async function askAdminAssistant(message: string, history: AssistantMessage[]) {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new Error("GEMINI_API_KEY לא הוגדר ב־Render.");
  const model = process.env.GEMINI_MODEL?.trim() || "gemini-2.5-flash";
  const contents = [...history.slice(-12), { role: "user", content: message }].map((item) => ({
    role: item.role === "assistant" ? "model" : "user",
    parts: [{ text: item.content.slice(0, 8000) }],
  }));
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: "אתה עוזר מנהל בעברית למערכת חיפוש. ענה בקצרה ובדיוק. מותר לך להסביר ולקרוא מצב, אך אינך מבצע מחיקות, שינויי הרשאות או שינויי הגדרות בלי אישור מפורש של המנהל. אל תבקש סודות, סיסמאות או מפתחות API." }] },
      contents,
      generationConfig: { temperature: 0.2, maxOutputTokens: 700 },
    }),
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload?.error?.message || "Gemini לא זמין כרגע.");
  return { answer: textFromGemini(payload), model };
}
