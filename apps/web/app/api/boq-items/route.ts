import { API_ROUTES } from '@cog/contracts';
import { load } from '@cog/design-system';
import { apiAsCaller } from '../../../lib/api';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const { searchParams } = new URL(request.url);
  const projectId = searchParams.get('projectId')?.trim() ?? '';
  if (!projectId) {
    return Response.json({ items: [] });
  }
  const client = await apiAsCaller();
  const res = await load(client, API_ROUTES.projectBoq, { params: { projectId } });
  if (res.kind !== 'ok') {
    return Response.json({ error: 'BOQ unavailable' }, { status: res.kind === 'refused' ? 403 : 503 });
  }
  return Response.json({
    items: res.data.items.map((item) => ({
      id: item.id,
      section: item.section,
      itemNo: item.itemNo,
      description: item.description,
      uom: item.uom,
      quantityMicros: item.quantityMicros,
      remainingMicros: item.remainingMicros,
      costRate: item.costRate,
    })),
  });
}
