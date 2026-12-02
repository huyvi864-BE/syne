import { createOrder, listOrdersForUser } from '@/domain/orders/service';

export async function GET() {
  return Response.json(await listOrdersForUser('u_1'));
}

export async function POST() {
  return Response.json(await createOrder('u_1'), { status: 201 });
}
