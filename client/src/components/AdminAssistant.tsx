import { useState } from "react";

const API_BASE = (import.meta.env.VITE_API_BASE_URL ?? "").replace(/\/$/, "");
type Message = { role: "user" | "assistant"; content: string };

async function callAssistant(messages: Message[]) {
  const last = messages[messages.length - 1];
  const response = await fetch(`${API_BASE}/api/admin/assistant`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: last.content, history: messages.slice(0, -1) }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || "העוזר אינו זמין.");
  return payload.answer as string;
}

export default function AdminAssistant() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const send = async (event: React.FormEvent) => {
    event.preventDefault();
    const content = input.trim();
    if (!content || busy) return;
    const next = [...messages, { role: "user" as const, content }];
    setMessages(next); setInput(""); setError(""); setBusy(true);
    try { setMessages([...next, { role: "assistant", content: await callAssistant(next) }]); }
    catch (e) { setError(e instanceof Error ? e.message : "העוזר אינו זמין."); }
    finally { setBusy(false); }
  };

  return <section dir="rtl" className="mt-6 rounded-2xl border border-fuchsia-200/15 bg-black/15 p-4">
    <h2 className="text-lg font-bold text-white">עוזר AI למנהל</h2>
    <p className="mt-1 text-xs text-white/60">הצ׳אט זמין רק לאחר התחברות מנהל. פעולות מחיקה ושינוי אבטחה אינן מבוצעות ללא אישור מפורש.</p>
    <div className="mt-3 max-h-64 space-y-2 overflow-y-auto rounded-xl bg-black/20 p-3">
      {messages.length === 0 && <p className="text-sm text-white/55">אפשר לשאול על מצב האתר, משתמשים, קודים והגדרות.</p>}
      {messages.map((item, index) => <div key={`${item.role}-${index}`} className={`rounded-xl p-2 text-sm ${item.role === "user" ? "bg-fuchsia-200/15 text-white" : "bg-white/10 text-white/85"}`}><b>{item.role === "user" ? "אתה" : "AI"}:</b> {item.content}</div>)}
    </div>
    {error && <p role="alert" className="mt-2 text-sm text-rose-200">{error}</p>}
    <form onSubmit={send} className="mt-3 flex gap-2"><input value={input} onChange={(e) => setInput(e.target.value)} placeholder="שאל את העוזר..." className="min-w-0 flex-1 rounded-xl bg-white px-3 py-2 text-slate-900"/><button disabled={busy} className="rounded-xl bg-[#f2a9d2] px-4 py-2 font-semibold text-[#30123e]">{busy ? "..." : "שלח"}</button></form>
  </section>;
}
