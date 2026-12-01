import { getUserWithOrders } from '../../../../src/domain/users/service.js';

export async function GET() {
  return Response.json(await getUserWithOrders('u_1'));
}

export async function DELETE() {
  return Response.json({ deleted: true });
}
