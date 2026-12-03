"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { API_URL } from "@/lib/api";

type ProductOption = { product_id: string; name: string; selling_price: number; batch_size: number };
type Group = { group_id: string; name: string; monthly_amount: string; allocation_method: string; products: { product_id: string; name: string }[] };
type Snapshot = {
  totals: { sales: number; variableCosts: number; contribution: number; fixedCosts: number; operatingProfit: number; units: number };
  products: { productId: string; name: string; monthlySales: number; allocatedFixedCost: number; netProfitMonthly: number }[];
  sharedCostGroups: { groupId: string; name: string; monthlyAmount: number; members: { productId: string; name: string; monthlySales: number; allocatedAmount: number; availability: string }[] }[];
  allocationBasis: string;
};
type AnswerEvent = {
  request_id: string;
  question: string;
  original_version_id: string;
  checked_version_id: string | null;
  approved_version_id: string | null;
  status: string;
  hold_reason: string | null;
  model_calls: number;
  dashboard_version_id: string | null;
  displayed_at: string | null;
};

const emptyForm = { name: "", monthlyAmount: "", productIds: [] as string[] };

export default function SharedCostsPage() {
  const router = useRouter();
  const [token, setToken] = useState("");
  const [products, setProducts] = useState<ProductOption[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [aiEvents, setAiEvents] = useState<AnswerEvent[]>([]);
  const [form, setForm] = useState(emptyForm);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const callApi = useCallback(async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${API_URL}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers },
      cache: "no-store",
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || "Permintaan gagal.");
    return data;
  }, [token]);

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const [productData, groupData, calculation, eventData] = await Promise.all([
        callApi("/products"), callApi("/finance/groups"), callApi("/finance/current"), callApi("/finance/ai/events"),
      ]);
      setProducts(productData.products || []);
      setGroups(groupData.groups || []);
      setSnapshot(calculation.snapshot || null);
      setAiEvents(eventData.events || []);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Gagal memuatkan data.");
    } finally { setLoading(false); }
  }, [callApi, token]);

  useEffect(() => {
    const savedToken = localStorage.getItem("token");
    if (!savedToken) { router.push("/login"); return; }
    // localStorage becomes available only after the client has hydrated.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setToken(savedToken);
  }, [router]);
  // The effect kicks off the initial authenticated fetch; state updates happen after its network requests settle.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); }, [load]);

  const resetForm = () => { setForm(emptyForm); setEditingId(null); };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const path = editingId ? `/finance/groups/${editingId}` : "/finance/groups";
      const result = await callApi(path, {
        method: editingId ? "PUT" : "POST",
        body: JSON.stringify({ name: form.name, monthlyAmount: Number(form.monthlyAmount), productIds: form.productIds }),
      });
      setGroups(result.groups || []);
      setSnapshot((await callApi("/finance/current")).snapshot);
      setNotice(editingId ? "Kumpulan kos dikemas kini dan pengiraan disegarkan." : "Kos dikongsi disimpan dan pengiraan disegarkan.");
      resetForm();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Gagal menyimpan kos.");
    } finally { setSaving(false); }
  };

  const edit = (group: Group) => {
    setEditingId(group.group_id);
    setForm({ name: group.name, monthlyAmount: String(Number(group.monthly_amount)), productIds: group.products.map((product) => product.product_id) });
    setNotice("");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const remove = async (group: Group) => {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const result = await callApi(`/finance/groups/${group.group_id}`, { method: "DELETE" });
      setGroups(result.groups || []);
      setSnapshot((await callApi("/finance/current")).snapshot);
      setNotice(`Kos "${group.name}" dipadam dan pengiraan disegarkan.`);
      if (editingId === group.group_id) resetForm();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Gagal memadam kumpulan kos.");
    } finally { setSaving(false); }
  };

  const toggleProduct = (productId: string) => {
    setForm((current) => ({ ...current, productIds: current.productIds.includes(productId)
      ? current.productIds.filter((id) => id !== productId)
      : [...current.productIds, productId] }));
  };

  const card = { background: "#fff", border: "1px solid #dbeafe", borderRadius: 16, padding: 18, boxShadow: "0 8px 24px rgba(15,50,100,.05)" } as const;
  const primaryButton = { border: 0, borderRadius: 9, background: "#0757a6", color: "#fff", padding: "11px 14px", fontWeight: 700, cursor: saving ? "wait" : "pointer" } as const;

  return (
    <main style={{ minHeight: "100vh", padding: "24px 14px 88px", background: "#f3f8ff", color: "#102344", fontFamily: "Arial,sans-serif" }}>
      <div style={{ maxWidth: 980, margin: "0 auto", display: "grid", gap: 15 }}>
        <header style={card}>
          <button type="button" onClick={() => router.push("/home")} style={{ ...primaryButton, background: "#eaf2ff", color: "#0757a6", marginBottom: 10 }}>Kembali</button>
          <h1 style={{ margin: "3px 0 8px", fontSize: 25 }}>Kos dikongsi antara produk</h1>
          <p style={{ margin: 0, color: "#5d6d83", lineHeight: 1.5 }}>Rekod sewa, utiliti atau kos bulanan yang digunakan oleh beberapa produk. CostSmart mengagihkannya mengikut anggaran hasil jualan bulanan setiap produk dalam kumpulan.</p>
        </header>

        {error && <div role="alert" style={{ ...card, borderColor: "#fecaca", color: "#b91c1c", background: "#fff7f7" }}>{error}</div>}
        {notice && <div role="status" style={{ ...card, borderColor: "#bbf7d0", color: "#166534", background: "#f0fdf4" }}>{notice}</div>}

        <section style={card}>
          <h2 style={{ margin: "0 0 14px", fontSize: 18 }}>{editingId ? "Edit kumpulan kos" : "Tambah kos dikongsi"}</h2>
          {products.length === 0 ? <p style={{ color: "#64748b" }}>Tambah produk dahulu sebelum menyediakan kumpulan kos.</p> : (
            <form onSubmit={submit} style={{ display: "grid", gap: 13 }}>
              <label style={{ display: "grid", gap: 5, fontWeight: 700, fontSize: 13 }}>Nama kos
                <input required maxLength={120} value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder="Contoh: Sewa dapur" style={{ border: "1px solid #cbd5e1", borderRadius: 9, padding: 11, fontSize: 15 }} />
              </label>
              <label style={{ display: "grid", gap: 5, fontWeight: 700, fontSize: 13 }}>Amaun sebulan (RM)
                <input required type="number" min="0" step="0.01" value={form.monthlyAmount} onChange={(event) => setForm({ ...form, monthlyAmount: event.target.value })} placeholder="500.00" style={{ border: "1px solid #cbd5e1", borderRadius: 9, padding: 11, fontSize: 15 }} />
              </label>
              <fieldset style={{ border: "1px solid #dbe4ef", borderRadius: 11, padding: 12 }}>
                <legend style={{ padding: "0 5px", fontWeight: 700, fontSize: 13 }}>Produk yang berkongsi kos</legend>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(190px,1fr))", gap: 8 }}>
                  {products.map((product) => <label key={product.product_id} style={{ display: "flex", gap: 8, alignItems: "center", border: "1px solid #e2e8f0", borderRadius: 9, padding: 10, cursor: "pointer" }}>
                    <input type="checkbox" checked={form.productIds.includes(product.product_id)} onChange={() => toggleProduct(product.product_id)} />
                    <span>{product.name}</span>
                  </label>)}
                </div>
              </fieldset>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button disabled={saving || loading} type="submit" style={primaryButton}>{saving ? "Menyimpan…" : editingId ? "Simpan perubahan" : "Tambah kos"}</button>
                {editingId && <button type="button" disabled={saving} onClick={resetForm} style={{ ...primaryButton, background: "#e2e8f0", color: "#334155" }}>Batal edit</button>}
              </div>
            </form>
          )}
        </section>

        <section style={card}>
          <h2 style={{ margin: "0 0 6px", fontSize: 18 }}>Kumpulan aktif</h2>
          <p style={{ margin: "0 0 12px", color: "#64748b", fontSize: 13 }}>Asas agihan semasa: {snapshot?.allocationBasis || "memuatkan…"}.</p>
          {loading ? <p>Memuatkan kos…</p> : groups.length === 0 ? <p style={{ color: "#64748b" }}>Belum ada kos dikongsi. Kos sedia ada pada produk masih dikira dalam analisis.</p> : <div style={{ display: "grid", gap: 10 }}>
            {groups.map((group) => {
              const calculationGroup = snapshot?.sharedCostGroups.find((item) => item.groupId === group.group_id);
              return <article key={group.group_id} style={{ border: "1px solid #e2eaf5", background: "#f9fbff", borderRadius: 12, padding: 14 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10, flexWrap: "wrap" }}>
                  <div><strong style={{ fontSize: 16 }}>{group.name}</strong><div style={{ marginTop: 4, color: "#64748b", fontSize: 13 }}>RM {Number(group.monthly_amount).toFixed(2)} sebulan · {group.products.map((product) => product.name).join(", ")}</div></div>
                  <div style={{ display: "flex", gap: 7 }}><button type="button" onClick={() => edit(group)} style={{ ...primaryButton, padding: "8px 10px", background: "#eaf2ff", color: "#0757a6" }}>Edit</button><button type="button" disabled={saving} onClick={() => void remove(group)} style={{ ...primaryButton, padding: "8px 10px", background: "#fff1f2", color: "#be123c" }}>Padam</button></div>
                </div>
                {calculationGroup && <div style={{ marginTop: 10, display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(160px,1fr))", gap: 7 }}>{calculationGroup.members.map((member) => <div key={member.productId} style={{ background: "#fff", border: "1px solid #e2e8f0", borderRadius: 9, padding: 9, fontSize: 13 }}><strong>{member.name}</strong><div>Anggaran jualan: RM {member.monthlySales.toFixed(2)}</div><div style={{ marginTop: 3, fontWeight: 700 }}>Bahagian kos: {member.availability === "available" ? `RM ${member.allocatedAmount.toFixed(2)}` : "tidak tersedia"}</div></div>)}</div>}
              </article>;
            })}
          </div>}
        </section>

        {snapshot && <section style={card}>
          <h2 style={{ margin: "0 0 10px", fontSize: 18 }}>Kiraan bulanan semasa</h2>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(145px,1fr))", gap: 8 }}>{[
            ["Jualan", snapshot.totals.sales], ["Kos berubah", snapshot.totals.variableCosts], ["Kos tetap", snapshot.totals.fixedCosts], ["Untung operasi", snapshot.totals.operatingProfit],
          ].map(([label, amount]) => <div key={String(label)} style={{ background: "#f5f9ff", borderRadius: 10, padding: 11 }}><div style={{ color: "#64748b", fontSize: 12 }}>{label}</div><strong>RM {Number(amount).toFixed(2)}</strong></div>)}</div>
          <p style={{ margin: "12px 0 0", fontSize: 12, color: "#64748b" }}>Kos yang dikongsi diagih untuk kumpulan masing-masing sahaja. Kos tetap sedia ada pada rekod produk terus diagih merentas produk perniagaan.</p>
        </section>}
        <section style={card}>
          <h2 style={{ margin: "0 0 8px", fontSize: 18 }}>Log semakan Tanya AI</h2>
          {aiEvents.length === 0 ? <p style={{ color: "#64748b", margin: 0 }}>Belum ada permintaan AI yang direkodkan.</p> : <div style={{ overflowX: "auto" }}><table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}><thead><tr>{["Soalan", "Asal", "Diperiksa", "Diluluskan", "Dashboard", "Panggilan", "Status"].map((heading) => <th key={heading} style={{ textAlign: "left", padding: 8, borderBottom: "1px solid #dbe4ef", whiteSpace: "nowrap" }}>{heading}</th>)}</tr></thead><tbody>{aiEvents.map((event) => <tr key={event.request_id}><td style={{ padding: 8, maxWidth: 270 }}>{event.question}</td><td style={{ padding: 8 }}>V{event.original_version_id}</td><td style={{ padding: 8 }}>{event.checked_version_id ? `V${event.checked_version_id}` : "—"}</td><td style={{ padding: 8 }}>{event.approved_version_id ? `V${event.approved_version_id}` : "—"}</td><td style={{ padding: 8 }}>{event.dashboard_version_id ? `V${event.dashboard_version_id}` : "—"}</td><td style={{ padding: 8 }}>{event.model_calls}</td><td style={{ padding: 8 }}><strong>{event.status}</strong>{event.hold_reason && <div style={{ color: "#9f1239", marginTop: 3 }}>{event.hold_reason}</div>}</td></tr>)}</tbody></table></div>}
        </section>
      </div>
    </main>
  );
}
