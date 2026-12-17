import { test, expect } from 'e2e';

test('attaches a report to an open order', async ({ request }) => {
  const orders = await request.get('/api/orders', { params: { status: 'open', page: 1 } });
  const [order] = await orders.json<{ id: number }[]>();

  const upload = new FormData();
  upload.append('report', new Blob(['id,total\n1,42\n'], { type: 'text/csv' }), 'report.csv');
  const attached = await request.post(`/api/orders/${order!.id}/reports`, { body: upload });
  expect(attached).toBeOK();
});
