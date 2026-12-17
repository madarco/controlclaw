import { NextRequest, NextResponse } from "next/server";

function validateEmail(email: string): boolean {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email);
}

function validateUrl(url: string): boolean {
  try {
    // If the URL doesn't start with http:// or https://, add https:// for validation
    let urlToValidate = url.trim();
    if (!urlToValidate.startsWith("http://") && !urlToValidate.startsWith("https://")) {
      urlToValidate = `https://${urlToValidate}`;
    }
    const urlObj = new URL(urlToValidate);
    return urlObj.protocol === "http:" || urlObj.protocol === "https:";
  } catch {
    return false;
  }
}

export async function POST(req: NextRequest) {
  try {
    // Try to parse as JSON first
    let body: Record<string, string>;
    const contentType = req.headers.get("content-type") || "";

    if (contentType.includes("application/json")) {
      body = await req.json();
    } else if (contentType.includes("application/x-www-form-urlencoded") || contentType.includes("multipart/form-data")) {
      // Handle form data
      const formData = await req.formData();
      body = Object.fromEntries(formData.entries()) as Record<string, string>;
    } else {
      // Try to read as text
      try {
        const text = await req.text();
        body = text ? JSON.parse(text) : {};
      } catch {
        body = {};
      }
    }

    console.log("Body:", body);

    // Extract and validate fields
    const email = (body.email || "").trim();
    const name = (body.name || "").trim();
    const storeUrl = (body.storeUrl || "").trim();

    // Validation errors
    const errors: string[] = [];

    if (!email) {
      errors.push("Email is required");
    } else if (!validateEmail(email)) {
      errors.push("Email is invalid");
    }

    if (!name) {
      errors.push("Name is required");
    }

    if (!storeUrl) {
      errors.push("Store URL is required");
    } else if (!validateUrl(storeUrl)) {
      errors.push("Store URL is invalid");
    }

    // If validation fails, set cookies and redirect
    if (errors.length > 0) {
      console.log("Validation errors:", errors);
      const response = NextResponse.redirect(new URL("/register", req.url));

      // Set cookies with form values
      response.cookies.set("register_email", email, {
        path: "/",
        maxAge: 60 * 5, // 5 minutes
        httpOnly: false, // Allow client-side access
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
      });

      response.cookies.set("register_name", name, {
        path: "/",
        maxAge: 60 * 5,
        httpOnly: false,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
      });

      response.cookies.set("register_storeUrl", storeUrl, {
        path: "/",
        maxAge: 60 * 5,
        httpOnly: false,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
      });

      response.cookies.set("register_errors", JSON.stringify(errors), {
        path: "/",
        maxAge: 60 * 5,
        httpOnly: false,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
      });

      return response;
    }

    // Validation passed - clear any existing cookies
    const successResponse = NextResponse.json({
      success: true,
      receivedAt: new Date().toISOString(),
      data: {
        email,
        name,
        storeUrl,
      },
    });

    // Clear cookies on success
    successResponse.cookies.delete("register_email");
    successResponse.cookies.delete("register_name");
    successResponse.cookies.delete("register_storeUrl");
    successResponse.cookies.delete("register_errors");

    // Log the received body
    console.log("POST body received:", JSON.stringify({ email, name, storeUrl }, null, 2));

    return successResponse;
  } catch (error) {
    console.error("Error processing POST request:", error);
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      },
      { status: 500 }
    );
  }
}
