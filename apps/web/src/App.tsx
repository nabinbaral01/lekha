import { Navigate, Route, Routes } from 'react-router-dom';
import { useSession } from './lib/session';
import { AppShell, FundLayout } from './components/Layout';
import { Spinner } from './components/ui';
import { Home, Login, SourcePage } from './pages/Home';
import VoucherEntry from './pages/VoucherEntry';
import CorrectVoucher from './pages/CorrectVoucher';
import { VoucherList, VoucherView } from './pages/Vouchers';
import { BudgetStatement, CashBook, ConsolidatedCashBook, FundDashboard, NextPhase, SourceCashBook, TdsPage } from './pages/Reports';
import Admin, { AuditPage } from './pages/Admin';
import IncomePage from './pages/Income';
import SalaryPage from './pages/Salary';
import { AdvancesPage } from './pages/Advances';
import { ConsolidatedGeneralLedger, ConsolidatedTabs, ConsolidatedTrialBalance, GeneralLedger, TrialBalance } from './pages/Ledger';

export default function App() {
  const { user, loading, can } = useSession();
  if (loading) return <Spinner />;
  if (!user) return <Login />;
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={<Home />} />
        <Route path="salary" element={<SalaryPage />} />
        <Route path="f/:source" element={<SourcePage />} />
        <Route path="f/:source/income" element={<IncomePage />} />
        <Route path="f/:source/cash-book" element={<SourceCashBook />} />
        <Route path="f/:source/:nature" element={<FundLayout />}>
          <Route index element={<FundDashboard />} />
          {can.write && <Route path="vouchers/new" element={<VoucherEntry />} />}
          {can.write && <Route path="vouchers/:id/edit" element={<VoucherEntry />} />}
          {can.admin && <Route path="vouchers/:id/correct" element={<CorrectVoucher />} />}
          <Route path="vouchers" element={<VoucherList />} />
          <Route path="vouchers/:id" element={<VoucherView />} />
          <Route path="cash-book" element={<CashBook />} />
          <Route path="general-ledger" element={<GeneralLedger />} />
          <Route path="trial-balance" element={<TrialBalance />} />
          <Route path="budget-statement" element={<BudgetStatement />} />
          <Route path="tds" element={<TdsPage />} />
          <Route path="advance" element={<AdvancesPage />} />
          <Route path="reports" element={<NextPhase titleKey="nav.reports" />} />
        </Route>
        {(can.admin || user.role === 'AUDITOR') && (
          <>
            <Route path="consolidated" element={<><ConsolidatedTabs /><ConsolidatedCashBook /></>} />
            <Route path="consolidated/general-ledger" element={<ConsolidatedGeneralLedger />} />
            <Route path="consolidated/trial-balance" element={<ConsolidatedTrialBalance />} />
          </>
        )}
        {(can.admin || user.role === 'AUDITOR') && <Route path="audit" element={<AuditPage />} />}
        {can.admin && <Route path="admin" element={<Admin />} />}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
