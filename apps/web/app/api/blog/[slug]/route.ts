import { after } from "next/server";
import { MAX_POST_BYTES, updateBlogPostSchema } from "@/lib/blog-api-schema";
import { verifyBlogSecret } from "@/lib/blog-api-auth";
import { revalidateBlogPost } from "@/lib/blog-revalidate";
import {
  deleteBlogPostBySlug,
  getAnyBlogPostBySlug,
  updateBlogPostBySlug,
} from "@/lib/supabase/blog-posts";
import { reportError } from "@/lib/observability";
import { parseJsonBodyWith } from "@/lib/request-validation";

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;

  try {
    const post = await getAnyBlogPostBySlug(slug);
    if (!post) {
      return Response.json({ error: "not_found" }, { status: 404 });
    }

    if (post.status === "draft") {
      const authError = verifyBlogSecret(request);
      if (authError) return authError;
    }

    return Response.json(post);
  } catch (error) {
    reportError("[blog-api] GET /api/blog/[slug] failed", error);
    return Response.json({ error: "Failed to get blog post" }, { status: 500 });
  }
}

export async function PATCH(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const authError = verifyBlogSecret(request);
  if (authError) return authError;

  const { slug } = await params;

  const parsed = await parseJsonBodyWith(request, updateBlogPostSchema, {
    message: "invalid_body",
    invalidJson: "invalid_json",
    maxSize: MAX_POST_BYTES,
  });
  if ("error" in parsed) return parsed.error;

  try {
    const result = await updateBlogPostBySlug(slug, parsed.data);
    after(() => {
      revalidateBlogPost(slug);
    });
    return Response.json(result);
  } catch (error) {
    if (error instanceof Error && error.message === "not_found") {
      return Response.json({ error: "not_found" }, { status: 404 });
    }

    reportError("[blog-api] PATCH /api/blog/[slug] failed", error);
    return Response.json({ error: "Failed to update blog post" }, { status: 500 });
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const authError = verifyBlogSecret(request);
  if (authError) return authError;

  const { slug } = await params;

  try {
    const result = await deleteBlogPostBySlug(slug);
    after(() => {
      revalidateBlogPost(slug);
    });
    return Response.json(result);
  } catch (error) {
    if (error instanceof Error && error.message === "not_found") {
      return Response.json({ error: "not_found" }, { status: 404 });
    }

    reportError("[blog-api] DELETE /api/blog/[slug] failed", error);
    return Response.json({ error: "Failed to delete blog post" }, { status: 500 });
  }
}
