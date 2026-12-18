import { Hono } from 'hono';
import { projectScopeOf, txOf } from '@cog/service-kit';
import { generateProjectReport, getCommandCentreOverview } from '../application/command-centre.js';

export function commandCentreRoutes(): Hono {
  const app = new Hono();

  app.get('/command-centre', async (c) => {
    const scope = projectScopeOf(c);
    const data = await getCommandCentreOverview(txOf(c), scope.all ? null : [...scope.ids]);
    return c.json(data);
  });

  app.get('/:projectId/reports/progress', async (c) => {
    const projectId = c.req.param('projectId');
    const reportType = (c.req.query('type') || 'wpr') as 'dpr' | 'wpr' | 'mpr' | 'executive_summary';
    const audience = (c.req.query('audience') || 'internal') as 'internal' | 'client';
    const toDate = c.req.query('toDate') || new Date().toISOString().slice(0, 10);
    const fromDate =
      c.req.query('fromDate') ||
      new Date(Date.now() - 7 * 86400 * 1000).toISOString().slice(0, 10);

    const report = await generateProjectReport(txOf(c), {
      projectId,
      reportType,
      audience,
      fromDate,
      toDate,
    });

    if (c.req.query('format') === 'csv') {
      const headers =
        audience === 'client'
          ? ['Activity Code', 'Activity', 'Planned %', 'Actual %', 'Variance (pp)', 'Delay (Days)', 'Status']
          : ['Activity Code', 'Activity', 'Planned %', 'Actual %', 'Variance (pp)', 'Delay (Days)', 'Responsible Employee', 'Department', 'Status'];
      const lines = [headers.join(',')];
      for (const r of report.planVsActual) {
        const rec = r as Record<string, unknown>;
        const cols =
          audience === 'client'
            ? [
                rec['activityCode'],
                rec['activity'],
                rec['plannedProgressPct'],
                rec['actualProgressPct'],
                rec['variancePp'],
                rec['delayDays'],
                rec['status'],
              ]
            : [
                rec['activityCode'],
                rec['activity'],
                rec['plannedProgressPct'],
                rec['actualProgressPct'],
                rec['variancePp'],
                rec['delayDays'],
                rec['responsibleEmployee'],
                rec['department'],
                rec['status'],
              ];
        lines.push(cols.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','));
      }
      return c.text(lines.join('\n'), 200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${report.project.code || 'project'}-${reportType}-${audience}.csv"`,
      });
    }

    return c.json(report);
  });

  return app;
}
