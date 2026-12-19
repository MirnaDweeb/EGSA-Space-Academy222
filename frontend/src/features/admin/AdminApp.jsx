import React from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';

import './styles/variables.css';
import './styles/global.css';

import ProtectedRoute from './routes/ProtectedRoute';
import RoleGuard from './routes/RoleGuard';
import DivisionGuard from './routes/DivisionGuard';
import AdminLayout from './layouts/AdminLayout';

import LoginPage from './pages/auth/LoginPage.jsx';
import RegisterPage from './pages/auth/RegisterPage.jsx';

import AdminGatewayPage from './pages/admin/AdminGatewayPage.jsx';
import AdminManagementPage from './pages/admin/AdminManagementPage.jsx';
import DivisionOverviewPage from './pages/admin/DivisionOverviewPage.jsx';
import StudentsListPage from './pages/admin/StudentsListPage.jsx';
import StudentDetailPage from './pages/admin/StudentDetailPage.jsx';
import ProgramsPage from './pages/admin/ProgramsPage.jsx';
import InstructorManagementPage from './pages/admin/InstructorManagementPage.jsx';
import ApplicationsPage from './pages/admin/ApplicationsPage.jsx';
import AuditLogsPage from './pages/admin/AuditLogsPage.jsx';
import FinancePage from './pages/admin/FinancePage.jsx';
import CohortsPage from './pages/admin/CohortsPage.jsx';
import CertificatesPage from './pages/admin/CertificatesPage.jsx';
import AdminNotificationsPage from './pages/admin/AdminNotificationsPage.jsx';
import ReportsPage from './pages/admin/ReportsPage.jsx';
import AssessmentsPage from './pages/admin/AssessmentsPage.jsx';
import FeedbackPage from './pages/admin/FeedbackPage.jsx';
import AiAssessmentReviewPage from './pages/admin/AiAssessmentReviewPage.jsx';
import SessionMonitoringPage from './pages/admin/SessionMonitoringPage.jsx';
import AdminMessagesPage from './pages/admin/AdminMessagesPage.jsx';
import WebsiteContentPage from './pages/admin/WebsiteContentPage.jsx';
import GateAccessPage from './pages/admin/GateAccessPage.jsx';
import AdminCommunitiesPage from './pages/admin/AdminCommunitiesPage.jsx';

import PublicVerifyPage from './pages/public/PublicVerifyPage.jsx';
import NotFoundPage from './pages/NotFoundPage.jsx';
import UnauthorizedPage from './pages/UnauthorizedPage.jsx';

import { useAuth } from './hooks/useAuth';
import { ROLES } from './constants/roles';

function AdminIndexRoute() {
  const { user } = useAuth();
  if (user?.role === ROLES.SUPER_ADMIN) {
    return <AdminGatewayPage />;
  }
  if (user?.role === ROLES.PRE_UNIVERSITY_ADMIN) {
    return <Navigate to="/admin/PRE_UNIVERSITY" replace />;
  }
  if (user?.role === ROLES.UNIVERSITY_ADMIN) {
    return <Navigate to="/admin/UNIVERSITY" replace />;
  }
  return <Navigate to="/login?role=admin" replace />;
}

/**
 * Admin Feature Module
 * Mounted at `/admin/*` in the shared EGSA Academy frontend.
 */
export default function AdminApp() {
  return (
    <Routes>
      {/* Admin Authentication Routes */}
      <Route path="login" element={<LoginPage />} />
      <Route path="register" element={<RegisterPage />} />
      <Route path="unauthorized" element={<UnauthorizedPage />} />

      {/* Certificate Verification (optional public utility) */}
      <Route path="verify/:token" element={<PublicVerifyPage />} />
      <Route path="verify" element={<PublicVerifyPage />} />

      {/* Protected Administrative Operations Area */}
      <Route element={<ProtectedRoute />}>
        <Route
          element={
            <RoleGuard
              allowedRoles={[
                ROLES.SUPER_ADMIN,
                ROLES.PRE_UNIVERSITY_ADMIN,
                ROLES.UNIVERSITY_ADMIN,
              ]}
            />
          }
        >
          <Route element={<AdminLayout />}>
            {/* Super Admin & Division Index Handler */}
            <Route index element={<AdminIndexRoute />} />

            {/* Platform Administrator Management (Super Admin Exclusive) */}
            <Route
              path="administrators"
              element={
                <RoleGuard allowedRoles={[ROLES.SUPER_ADMIN]}>
                  <AdminManagementPage />
                </RoleGuard>
              }
            />

            {/* Website Content Management (CMS) */}
            <Route path="website-content" element={<WebsiteContentPage />} />

            {/* Student Gate Access Management */}
            <Route path="gate-access" element={<GateAccessPage />} />

            {/* Cohort Community Oversight & Moderation */}
            <Route path="communities" element={<AdminCommunitiesPage />} />

            {/* Legacy un-scoped admin operational URL redirects */}
            <Route path="dashboard" element={<Navigate to="/admin" replace />} />
            <Route path="instructors" element={<Navigate to="/admin" replace />} />
            <Route path="programs" element={<Navigate to="/admin" replace />} />
            <Route path="cohorts" element={<Navigate to="/admin" replace />} />
            <Route path="sessions" element={<Navigate to="/admin" replace />} />
            <Route path="assessments" element={<Navigate to="/admin" replace />} />
            <Route path="ai-assessments" element={<Navigate to="/admin" replace />} />
            <Route path="applications" element={<Navigate to="/admin" replace />} />
            <Route path="invoices" element={<Navigate to="/admin" replace />} />
            <Route path="payments" element={<Navigate to="/admin" replace />} />
            <Route path="certificates" element={<Navigate to="/admin" replace />} />
            <Route path="feedback" element={<FeedbackPage />} />
            <Route path="notifications" element={<Navigate to="/admin" replace />} />
            <Route path="audit-logs" element={<Navigate to="/admin" replace />} />
            <Route path="reports" element={<Navigate to="/admin" replace />} />

            {/* Division-Scoped Administration Workspaces */}
            <Route path=":division" element={<DivisionGuard />}>
              <Route index element={<DivisionOverviewPage />} />
              <Route path="students" element={<StudentsListPage />} />
              <Route path="students/:id" element={<StudentDetailPage />} />
              <Route path="gate-access" element={<GateAccessPage />} />
              <Route path="instructors" element={<InstructorManagementPage />} />
              <Route path="programs" element={<ProgramsPage />} />
              <Route path="cohorts" element={<CohortsPage />} />
              <Route path="sessions" element={<SessionMonitoringPage />} />
              <Route path="assessments" element={<AssessmentsPage />} />
              <Route path="ai-assessments" element={<AiAssessmentReviewPage />} />
              <Route path="applications" element={<ApplicationsPage />} />
              <Route path="payments" element={<FinancePage />} />
              <Route path="invoices" element={<Navigate to="../payments" relative="path" replace />} />
              <Route path="certificates" element={<CertificatesPage />} />
              <Route path="feedback" element={<FeedbackPage />} />
              <Route path="notifications" element={<AdminNotificationsPage />} />
              <Route path="messages" element={<AdminMessagesPage />} />
              <Route path="messages/:conversationId" element={<AdminMessagesPage />} />
              <Route path="audit-logs" element={<AuditLogsPage />} />
              <Route path="reports" element={<ReportsPage />} />
              <Route path="communities" element={<AdminCommunitiesPage />} />
              <Route path="website-content" element={<WebsiteContentPage />} />
            </Route>
            <Route path="messages" element={<AdminMessagesPage />} />
            <Route path="messages/:conversationId" element={<AdminMessagesPage />} />
          </Route>
        </Route>
      </Route>

      {/* 404 Catch-All */}
      <Route path="*" element={<NotFoundPage />} />
    </Routes>
  );
}
