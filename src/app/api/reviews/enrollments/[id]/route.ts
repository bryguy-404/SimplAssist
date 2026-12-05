import { reviewRoute, reviewRequestBody } from "@/lib/reviews/routes.server";
import { reviewEnrollmentAction } from "@/lib/reviews/service.server";
export const POST = async (request: Request, props: { params: Promise<{ id: string }> }) => {
  const params = await props.params;

  return reviewRoute(async (businessId, ownerId) =>
    reviewEnrollmentAction(
      businessId,
      ownerId,
      params.id,
      await reviewRequestBody(request),
    ),
  );
};
