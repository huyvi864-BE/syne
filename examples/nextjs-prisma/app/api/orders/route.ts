import { createOrder, listOrdersForUser } from '../../../src/domain/orders/service.js';

export async function GET() {
  return Response.json(await listOrdersForUser('u_1'));
}

export async function POST() {
  return Response.json(await createOrder('u_1'), { status: 201 });
}
