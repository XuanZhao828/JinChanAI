// Keep legacy single roles; the combined role fits the existing VARCHAR(16) column.
export const reportRoles = ['employee', 'manager', 'employee_manager'];
export const canSubmitReport = actor => ['employee', 'employee_manager'].includes(actor?.role);
export const canManageReports = actor => ['manager', 'employee_manager'].includes(actor?.role);
export const readableEmployeeIds = actor => [...new Set([
  ...(canSubmitReport(actor) ? [actor.feishuOpenId] : []),
  ...(canManageReports(actor) ? actor.queryScopeFeishuOpenIds || [] : []),
])];
