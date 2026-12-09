import { orderDocument } from '../../../../../purchase-orders/[id]/document/route';

export const dynamic = 'force-dynamic';

/** `GET /projects/<projectId>/orders/<id>/document`: the order's PDF from inside its project, and back to that page (N-11). */
export async function GET(request: Request, { params }: { params: Promise<{ projectId: string; id: string }> }): Promise<Response> {
  const { projectId, id } = await params;
  return orderDocument(request, id, `/projects/${projectId}/orders/${id}`);
}
