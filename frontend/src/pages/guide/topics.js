// Темы «Инструкции»: кому показывать, куда ведёт кнопка и какие снимки.
// Роли: a — администратор, s — складовщик, c — бухгалтер, i — инвестор.
// Тексты — в переводах, `guide.topics.<key>`; названия кнопок там подставлены
// ссылками `$t(…)` на подписи самих экранов, поэтому переименованная кнопка
// меняется и здесь. Снимки — с учебной базы; при переделке экрана их обновляют.
const files = import.meta.glob("./img/*.jpg", { eager: true, query: "?url", import: "default" });
export const image = (name) => files[`./img/${name}.jpg`];

export const ROLE = { ADMIN: "a", STOREKEEPER: "s", ACCOUNTANT: "c", INVESTOR: "i" };

export const PATHS = {
  sale: { a: "/admin", s: "/app/checkout" },
  receipts: { a: "/admin/receipts", s: "/app/receipts", c: "/acc" },
  stock: { a: "/admin/catalog", s: "/app" },
  supplies: { a: "/admin/catalog?tab=supplies", s: "/app?tab=supplies" },
  finance: { a: "/admin/finance", c: "/acc/finance", i: "/inv/finance" },
  approvals: { a: "/admin/approvals", s: "/app/approvals", i: "/inv" },
  goods: { i: "/inv/goods" },
  sales: { i: "/inv/sales" },
};

export const GROUPS = [
  { key: "consent", topics: [{ key: "consent", for: "i", to: "approvals" }, { key: "goods", for: "i", to: "goods" }] },
  {
    key: "sale",
    topics: [
      { key: "sell", for: "as", to: "sale", images: ["cut", "cart"] },
      { key: "watchSales", for: "i", to: "sales" },
      { key: "debt", for: "as", to: "receipts" },
      { key: "refund", for: "a", to: "receipts" },
    ],
  },
  {
    key: "stock",
    topics: [
      { key: "receiveStore", for: "s", to: "stock", images: ["receive"] },
      { key: "receive", for: "a", to: "stock" },
      { key: "price", for: "a", to: "supplies", images: ["price"] },
      { key: "writeOff", for: "as", to: "stock", images: ["writeoff"] },
      { key: "count", for: "as", to: "stock", images: ["count"] },
      { key: "trace", for: "as", to: "stock", images: ["history"] },
      { key: "returnSupplier", for: "a", to: "stock" },
    ],
  },
  {
    key: "finance",
    topics: [
      { key: "advance", for: "a", to: "finance", images: ["advance"] },
      { key: "expense", for: "a", to: "finance", images: ["expense"] },
      { key: "tax", for: "a", to: "finance" },
      { key: "taxSeen", for: "ci", to: "finance" },
      { key: "cashflow", for: "aci", to: "finance", images: ["cashflow"] },
      { key: "opening", for: "a", to: "finance", images: ["opening"] },
      { key: "balance", for: "aci", to: "finance", images: ["balance"] },
      { key: "drill", for: "aci", to: "finance", images: ["drill"] },
      { key: "fix", for: "a", to: "finance" },
    ],
  },
];

// Словарь и частые случаи: те же роли.
export const WORDS = [
  ["pnl", "aci"], ["cashflow", "aci"], ["balance", "aci"], ["operating", "aci"], ["investing", "aci"],
  ["financing", "aci"], ["net", "aci"], ["advance", "asci"], ["asset", "aci"], ["wear", "aci"],
  ["accrued", "aci"], ["lot", "asci"], ["noPrice", "as"], ["debt", "asc"],
];
export const PROBLEMS = [
  ["unbalanced", "aci"], ["noReturn", "a"], ["mistake", "a"], ["closed", "a"], ["waiting", "as"],
  ["noStock", "as"], ["recount", "as"], ["hidden", "aci"],
];
