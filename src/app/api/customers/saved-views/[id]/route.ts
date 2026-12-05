import { customerId, customerRoute } from "@/lib/customers/http.server";
import { deleteView } from "@/lib/customers/service.server";
export async function DELETE(_request: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  return customerRoute(true, async (scope) => {
    await deleteView(scope, customerId(params.id));
    return { deleted: true };
  });
}
