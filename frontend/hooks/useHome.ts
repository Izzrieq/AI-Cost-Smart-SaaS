// hooks/useHome.ts
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { API_URL } from "@/lib/api";
import { deriveFinanceSummary, type FinanceSnapshot } from "@/lib/finance";

interface User {
  user_id: string;
  name: string;
  email: string;
  role: string;
}

interface Business {
  business_id: string;
  user_id: string;
  name: string;
  description: string;
  type: string;
  created_at: string;
}

interface HomeStats {
  hasBusiness: boolean;
  business_id?: string;
  totalKos: number;
  marginPurata: number;
  totalProducts: number;
  latestProducts: { name: string; selling_price: number; margin_percentage: number }[];
  calculationVersionId?: string;
  calculationSnapshot?: FinanceSnapshot;
}

interface AiExchange {
  question: string;
  answer: string;
  savedAt: string;
}

export function useHome() {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [business, setBusiness] = useState<Business | null>(null);
  const [stats, setStats] = useState<HomeStats | null>(null);
  const [loading, setLoading] = useState(true);

  // AI state
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiResponse, setAiResponse] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const [aiExchange, setAiExchange] = useState<AiExchange | null>(null);
  const [aiSessionKey, setAiSessionKey] = useState<string | null>(null);

  const saveAiExchange = (question: string, answer: string) => {
    const exchange = { question, answer, savedAt: new Date().toISOString() };
    setAiExchange(exchange);
    if (aiSessionKey) {
      try {
        window.sessionStorage.setItem(aiSessionKey, JSON.stringify(exchange));
      } catch (error) {
        console.warn("Unable to keep the Tanya AI exchange for this session.", error);
      }
    }
  };

  const refreshFinance = async (token: string) => {
    const response = await fetch(`${API_URL}/finance/current`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    });
    if (!response.ok) throw new Error("Tidak dapat memuatkan versi pengiraan semasa.");
    const result = await response.json() as { versionId: string; snapshot: FinanceSnapshot };
    const snapshot = result.snapshot;
    const financeStats = {
      ...deriveFinanceSummary(snapshot),
      calculationVersionId: String(result.versionId),
      calculationSnapshot: snapshot,
    };
    setStats((current) => ({ ...(current || { hasBusiness: true, totalKos: 0, marginPurata: 0, totalProducts: 0, latestProducts: [] }), ...financeStats }));
    return { versionId: String(result.versionId), snapshot };
  };

  // ─── Fetch data ──────────────────────────────────────────────────────────
  useEffect(() => {
    const token = localStorage.getItem("token");
    if (!token) {
      router.push("/login");
      return;
    }

    const fetchData = async () => {
      try {
        const [userRes, businessRes, statsRes, financeRes] = await Promise.all([
          fetch(`${API_URL}/me`, { headers: { Authorization: `Bearer ${token}` } }),
          fetch(`${API_URL}/business`, { headers: { Authorization: `Bearer ${token}` } }),
          fetch(`${API_URL}/home/stats`, { headers: { Authorization: `Bearer ${token}` } }),
          fetch(`${API_URL}/finance/current`, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" }),
        ]);

        if (!userRes.ok) {
          router.push("/login");
          return;
        }

        const userData = await userRes.json();
        const businessData = await businessRes.json();
        const statsData = await statsRes.json();
        const financeData = financeRes.ok
          ? await financeRes.json() as { versionId: string; snapshot: FinanceSnapshot }
          : null;
        const snapshot = financeData?.snapshot;
        if (snapshot) {
          Object.assign(statsData, deriveFinanceSummary(snapshot));
          statsData.calculationVersionId = String(financeData.versionId);
          statsData.calculationSnapshot = snapshot;
        }

        setUser(userData.user);
        const sessionKey = `costsmart_tanya_exchange_${userData.user.user_id}`;
        setAiSessionKey(sessionKey);
        try {
          const savedExchange = window.sessionStorage.getItem(sessionKey);
          if (savedExchange) {
            const parsed = JSON.parse(savedExchange) as Partial<AiExchange>;
            if (typeof parsed.question === "string" && typeof parsed.answer === "string") {
              const exchange = {
                question: parsed.question,
                answer: parsed.answer,
                savedAt: typeof parsed.savedAt === "string" ? parsed.savedAt : "",
              };
              setAiExchange(exchange);
              setAiPrompt(exchange.question);
              setAiResponse(exchange.answer);
            }
          }
        } catch (error) {
          console.warn("Unable to restore the Tanya AI exchange for this session.", error);
        }
        setBusiness(businessData.business);
        setStats(statsData);
      } catch (err) {
        console.error("Fetch error:", err);
        router.push("/login");
      } finally {
        setLoading(false);
      }
    };

    fetchData();
  }, [router]);

  // ─── AI function ─────────────────────────────────────────────────────────
  const askAI = async (question: string) => {
    if (!question.trim()) return;

    setAiPrompt(question);
    setAiLoading(true);
    setAiResponse("");
    setAiExchange(null);

    try {
      const token = localStorage.getItem("token");
      if (!token) throw new Error("Sesi tamat. Sila log masuk semula.");
      let dashboard = await refreshFinance(token);
      const startResponse = await fetch(`${API_URL}/finance/ai/start`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ question, versionId: dashboard.versionId, period: dashboard.snapshot.period }),
        cache: "no-store",
      });
      const started = await startResponse.json().catch(() => ({}));
      if (!startResponse.ok) {
        if (startResponse.status === 409) {
          dashboard = await refreshFinance(token);
          setAiResponse("Data perniagaan berubah. Dashboard telah dimuat semula; sila hantar soalan sekali lagi.");
          setAiLoading(false);
          return;
        }
        throw new Error(started.message || "Tidak dapat menyediakan konteks AI.");
      }

      if (started.cached) {
        dashboard = await refreshFinance(token);
        if (dashboard.versionId !== String(started.versionId)) {
          setAiResponse("Dashboard berubah sebelum jawapan tersimpan boleh digunakan. Data telah disegarkan; sila tanya semula.");
          setAiLoading(false);
          return;
        }
        const cachedPublication = await fetch(`${API_URL}/finance/ai/publish`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ requestId: started.requestId, dashboardVersionId: dashboard.versionId, period: dashboard.snapshot.period }),
          cache: "no-store",
        });
        const cachedResult = await cachedPublication.json().catch(() => ({}));
        if (cachedPublication.ok && cachedResult.displayed && cachedResult.answer) {
          setAiResponse(cachedResult.answer);
          saveAiExchange(question, cachedResult.answer);
        } else {
          setAiResponse("Jawapan tersimpan tidak dipaparkan kerana versi dashboard telah berubah. Sila tanya semula.");
        }
        setAiLoading(false);
        return;
      }

      const res = await fetch("/api/ai", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt: question,
          stats: {
            totalProducts: dashboard.snapshot.products.length,
            marginPurata: deriveFinanceSummary(dashboard.snapshot).marginPurata,
            totalKos: deriveFinanceSummary(dashboard.snapshot).totalKos,
          },
          products: dashboard.snapshot.products.map((product) => ({ name: product.name, selling_price: product.sellingPrice, margin_percentage: product.netProfitMarginPct })),
          financeSnapshot: started.snapshot,
          requestId: started.requestId,
        }),
      });

      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        if (res.status === 409) await refreshFinance(token);
        setAiResponse(errorData.reply || "Maaf, berlaku ralat.");
        setAiLoading(false);
        return;
      }

      const reader = res.body?.getReader();
      const decoder = new TextDecoder();

      if (!reader) {
        setAiResponse("Maaf, tidak dapat membaca respons.");
        setAiLoading(false);
        return;
      }

      let accumulated = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value);
        const lines = chunk.split("\n").filter((line) => line.trim());
        for (const line of lines) {
          try {
            const parsed = JSON.parse(line);
            if (parsed.chunk) {
              accumulated += parsed.chunk;
            }
          } catch (e) {
            // ignore parse errors
          }
        }
      }
      const approvedVersionId = res.headers.get("X-CostSmart-Version");
      const requestId = res.headers.get("X-CostSmart-Request") || started.requestId;
      dashboard = await refreshFinance(token);
      if (!approvedVersionId || dashboard.versionId !== approvedVersionId) {
        setAiResponse("Dashboard berubah sebelum jawapan boleh dipaparkan. Data telah disegarkan; sila tanya semula.");
        setAiLoading(false);
        return;
      }
      const publicationResponse = await fetch(`${API_URL}/finance/ai/publish`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ requestId, dashboardVersionId: dashboard.versionId, period: dashboard.snapshot.period }),
        cache: "no-store",
      });
      const publication = await publicationResponse.json().catch(() => ({}));
      if (!publicationResponse.ok || !publication.displayed || !publication.answer) {
        setAiResponse("Jawapan ditahan kerana versi pengiraan tidak lagi sepadan dengan dashboard. Muat semula data dan tanya semula.");
        setAiLoading(false);
        return;
      }
      accumulated = publication.answer;
      setAiResponse(accumulated);
      saveAiExchange(question, accumulated);
      setAiLoading(false);
    } catch (error) {
      console.error("AI Error:", error);
      setAiResponse("Maaf, berlaku ralat. Sila cuba sebentar lagi.");
      setAiLoading(false);
    }
  };

  // ─── Helpers ──────────────────────────────────────────────────────────────
  const getFirstName = () => (user ? user.name.split(" ")[0] : "");
  const formatRM = (val: number) =>
    `RM ${val.toLocaleString("ms-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  const getMarginStatus = (margin: number) => {
    if (margin === 0) return { label: "Tiada Rekod", bg: "#f3f4f6", text: "#9ca3af", bar: "#e5e7eb" };
    if (margin >= 30) return { label: "Sihat", bg: "#f0fdf4", text: "#16a34a", bar: "#4ade80" };
    if (margin >= 15) return { label: "Sederhana", bg: "#fffbeb", text: "#d97706", bar: "#fbbf24" };
    return { label: "Rendah", bg: "#fef2f2", text: "#ef4444", bar: "#f87171" };
  };

  const quotes = [
    "Smart Cost. Turning Numbers Into Growth.",
    "Kawal kos, tingkatkan untung.",
    "Setiap sen yang dijimatkan adalah keuntungan.",
    "Perniagaan bijak bermula dengan kos yang terkawal.",
  ];
  const quote = quotes[new Date().getDay() % quotes.length];

  const marginStatus = getMarginStatus(stats?.marginPurata ?? 0);
  const hasProducts = (stats?.totalProducts ?? 0) > 0;
  const marginVal = stats?.marginPurata ?? 0;
  const marginPercent = Math.min(marginVal, 100);

  return {
    // state
    user,
    business,
    stats,
    loading,
    aiPrompt,
    setAiPrompt,
    aiResponse,
    aiLoading,
    aiExchange,
    // helpers
    getFirstName,
    formatRM,
    getMarginStatus,
    quote,
    marginStatus,
    hasProducts,
    marginVal,
    marginPercent,
    // actions
    askAI,
    router,
  };
}
