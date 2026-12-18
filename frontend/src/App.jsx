import { lazy } from "react";
import { Navigate, Route, Routes } from "react-router-dom";

import FinanceGate from "./components/FinanceGate.jsx";
import Layout from "./components/Layout.jsx";
import ApprovalSent from "./components/ApprovalSent.jsx";
import OfflineBanner from "./components/OfflineBanner.jsx";
import ProtectedRoute from "./components/ProtectedRoute.jsx";
import { useAuth } from "./auth/AuthContext.jsx";

import Login from "./pages/Login.jsx";

// Экраны грузятся по требованию: раньше всё приложение приезжало одним файлом
// в 808 кБ (245 кБ в сжатом виде), хотя кассиру нужна касса, а бухгалтеру —
// чеки и финансы. Вход остаётся в основном файле — он первый экран любого
// пользователя. Запасной «Загрузка…» показывает Layout (Suspense вокруг Outlet).
const Dashboard = lazy(() => import("./pages/admin/Dashboard.jsx"));
const Stock = lazy(() => import("./pages/admin/Stock.jsx"));
const Pricing = lazy(() => import("./pages/admin/Pricing.jsx"));
const Cash = lazy(() => import("./pages/admin/Cash.jsx"));
const Clients = lazy(() => import("./pages/admin/Clients.jsx"));
const Receipts = lazy(() => import("./pages/admin/Receipts.jsx"));
const Finance = lazy(() => import("./pages/admin/Finance.jsx"));
const Payroll = lazy(() => import("./pages/admin/Payroll.jsx"));
const Staff = lazy(() => import("./pages/admin/Staff.jsx"));
const InvestorHistory = lazy(() => import("./pages/InvestorHistory.jsx"));
const CustomerOrders = lazy(() => import("./pages/customer/CustomerOrders.jsx"));
const Checkout = lazy(() => import("./pages/store/Checkout.jsx"));
const StoreReceipts = lazy(() => import("./pages/store/StoreReceipts.jsx"));
// Полка остатков (D-200) — внутри «Склада»; у бухгалтера (только смотрит) — свой
// пункт меню.
const Shelf = lazy(() => import("./components/Shelf.jsx"));

const Approvals = lazy(() => import("./pages/Approvals.jsx"));
const InvestorGoods = lazy(() => import("./pages/InvestorGoods.jsx"));
const InvestorSales = lazy(() => import("./pages/InvestorSales.jsx"));
const Guide = lazy(() => import("./pages/Guide.jsx"));

const ADMIN_NAV = [
  {
    section: "nav.sectionDaily",
    items: [
      { to: "/admin", label: "nav.checkout", end: true, icon: "cart" },
      { to: "/admin/receipts", label: "nav.receipts", icon: "receipt" },
      { to: "/admin/clients", label: "nav.clients", icon: "users" },
      { to: "/admin/catalog", label: "nav.warehouse", icon: "package" },
      { to: "/admin/finance", label: "nav.finance", icon: "clipboard" },
      { to: "/admin/cash", label: "nav.cash", icon: "wallet" },
      { to: "/admin/payroll", label: "nav.payroll", icon: "users" },
      { to: "/admin/approvals", label: "nav.approvals", icon: "clipboard", approvals: true },
    ],
  },
  {
    section: "nav.sectionRare",
    items: [
      { to: "/admin/dashboard", label: "nav.dashboard", icon: "dashboard" },
      { to: "/admin/pricing", label: "nav.pricing", icon: "tag" },
      { to: "/admin/staff", label: "nav.staff", icon: "user" },
      { to: "/admin/guide", label: "nav.guide", icon: "info" },
    ],
  },
];

const STORE_NAV = [
  {
    items: [
      { to: "/app/checkout", label: "nav.checkout", icon: "cart" },
      { to: "/app/receipts", label: "nav.receipts", icon: "receipt" },
      { to: "/app/clients", label: "nav.clients", icon: "users" },
      { to: "/app", label: "nav.warehouse", end: true, icon: "package" },
      { to: "/app/approvals", label: "nav.approvals", icon: "clipboard", approvals: true },
      { to: "/app/guide", label: "nav.guide", icon: "info" },
    ],
  },
];

// Бухгалтер: проверяет, а не участвует. Чеки с себестоимостью и маржой, журнал
// действий (он же вкладка на экране чеков), финансовый отчёт и обзор — всё
// только на просмотр. Кассы и склада у него нет ни в меню, ни на сервере;
// «Клиенты» (долги, возраст долга, акт сверки) — только чтение (CLI-08).
const ACCOUNTANT_NAV = [
  {
    items: [
      { to: "/acc", label: "nav.receipts", end: true, icon: "receipt" },
      { to: "/acc/clients", label: "nav.clients", icon: "users" },
      { to: "/acc/finance", label: "nav.finance", icon: "clipboard" },
      { to: "/acc/cash", label: "nav.cash", icon: "wallet" },
      { to: "/acc/payroll", label: "nav.payroll", icon: "users" },
      { to: "/acc/dashboard", label: "nav.dashboard", icon: "dashboard" },
      { to: "/acc/shelf", label: "nav.shelf", icon: "archive" },
      { to: "/acc/guide", label: "nav.guide", icon: "info" },
    ],
  },
];

// Инвестор: согласует закупки и оплату поставщику (D-260), видит продажи (D-257),
// закупы, финансы, кассу и журнал всех действий.
const INVESTOR_NAV = [
  {
    items: [
      { to: "/inv", label: "nav.approvals", end: true, icon: "clipboard", approvals: true },
      { to: "/inv/sales", label: "nav.sales", icon: "cart" },
      { to: "/inv/goods", label: "nav.goods", icon: "package" },
      { to: "/inv/finance", label: "nav.finance", icon: "wallet" },
      { to: "/inv/cash", label: "nav.cash", icon: "wallet" },
      { to: "/inv/history", label: "nav.audit", icon: "clipboard" },
      { to: "/inv/guide", label: "nav.guide", icon: "info" },
    ],
  },
];

const CUSTOMER_NAV = [
  {
    items: [{ to: "/me", label: "nav.myOrders", end: true, icon: "receipt" }],
  },
];

export default function App() {
  const { isAuthenticated, isAdmin, isAccountant, isInvestor, isCustomer } = useAuth();

  const home = !isAuthenticated
    ? "/login"
    : isCustomer
    ? "/me"
    : isInvestor
    ? "/inv"
    : isAccountant
    ? "/acc"
    : isAdmin
    ? "/admin"
    : "/app/checkout";

  return (
    <>
    {/* Нет связи — сверху честно сказано (волна 2, XL-12). */}
    <OfflineBanner />
    <Routes>
      <Route path="/login" element={<Login />} />

      {/* Admin area */}
      <Route
        element={
          <ProtectedRoute requireAdmin>
            <Layout nav={ADMIN_NAV} />
          </ProtectedRoute>
        }
      >
        <Route path="/admin" element={<Checkout />} />
        <Route
          path="/admin/dashboard"
          element={
            <FinanceGate>
              <Dashboard />
            </FinanceGate>
          }
        />
        <Route path="/admin/catalog" element={<Stock />} />
        <Route path="/admin/supply" element={<Navigate to="/admin/catalog?tab=movement" replace />} />
        <Route path="/admin/pricing" element={<Pricing />} />
        <Route path="/admin/clients" element={<Clients />} />
        <Route path="/admin/receipts" element={<Receipts />} />
        <Route
          path="/admin/finance"
          element={
            <FinanceGate>
              <Finance />
            </FinanceGate>
          }
        />
        <Route
          path="/admin/cash"
          element={
            <FinanceGate>
              <Cash />
            </FinanceGate>
          }
        />
        <Route
          path="/admin/payroll"
          element={
            <FinanceGate>
              <Payroll />
            </FinanceGate>
          }
        />
        <Route path="/admin/approvals" element={<Approvals />} />
        <Route path="/admin/staff" element={<Staff />} />
        <Route path="/admin/guide" element={<Guide />} />
        {/* «Входящие остатки» убраны из программы по просьбе владельца
            (2026-12-18): внесённые долги и авансы остаются в данных клиентов. */}
        <Route path="/admin/opening-balances" element={<Navigate to="/admin/clients" replace />} />
        <Route path="/admin/expenses" element={<Navigate to="/admin/finance" replace />} />
      </Route>

      {/* Storekeeper area */}
      <Route
        element={
          <ProtectedRoute>
            <Layout nav={STORE_NAV} />
          </ProtectedRoute>
        }
      >
        <Route path="/app" element={<Stock />} />
        <Route path="/app/checkout" element={<Checkout />} />
        <Route path="/app/clients" element={<Clients />} />
        <Route path="/app/receipts" element={<StoreReceipts />} />
        <Route path="/app/supplies" element={<Navigate to="/app?tab=supplies" replace />} />
        <Route path="/app/shelf" element={<Navigate to="/app?tab=shelf" replace />} />
        <Route path="/app/approvals" element={<Approvals />} />
        <Route path="/app/guide" element={<Guide />} />
      </Route>

      {/* Инвестор */}
      <Route element={<ProtectedRoute requireInvestor><Layout nav={INVESTOR_NAV} /></ProtectedRoute>}>
        <Route path="/inv" element={<Approvals />} />
        <Route path="/inv/sales" element={<InvestorSales />} />
        <Route path="/inv/goods" element={<InvestorGoods />} />
        <Route path="/inv/finance" element={<Finance />} />
        <Route path="/inv/cash" element={<Cash />} />
        <Route path="/inv/history" element={<InvestorHistory />} />
        <Route path="/inv/guide" element={<Guide />} />
      </Route>

      {/* Бухгалтер — отдельный раздел, всё только на просмотр */}
      <Route
        element={
          <ProtectedRoute requireAccountant>
            <Layout nav={ACCOUNTANT_NAV} />
          </ProtectedRoute>
        }
      >
        <Route path="/acc" element={<Receipts />} />
        <Route path="/acc/clients" element={<Clients />} />
        <Route path="/acc/shelf" element={<Shelf />} />
        <Route path="/acc/guide" element={<Guide />} />
        <Route
          path="/acc/finance"
          element={
            <FinanceGate>
              <Finance />
            </FinanceGate>
          }
        />
        <Route
          path="/acc/cash"
          element={
            <FinanceGate>
              <Cash />
            </FinanceGate>
          }
        />
        <Route
          path="/acc/payroll"
          element={
            <FinanceGate>
              <Payroll />
            </FinanceGate>
          }
        />
        <Route
          path="/acc/dashboard"
          element={
            <FinanceGate>
              <Dashboard />
            </FinanceGate>
          }
        />
      </Route>

      {/* Customer self-service portal */}
      <Route
        element={
          <ProtectedRoute requireCustomer>
            <Layout nav={CUSTOMER_NAV} />
          </ProtectedRoute>
        }
      >
        <Route path="/me" element={<CustomerOrders />} />
      </Route>

      <Route path="*" element={<Navigate to={home} replace />} />
    </Routes>
    <ApprovalSent />
    </>
  );
}
