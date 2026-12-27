
function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store" }
  });
}

function decodeTokenPayload(token) {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("Invalid Firebase token.");
  }

  const payload = parts[1]
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  return JSON.parse(atob(payload));
}

async function verifyFirebaseIdToken(idToken, apiKey) {
  if (!apiKey) {
    throw new Error("Firebase API key is not configured.");
  }

  if (typeof idToken !== "string" || idToken.length < 100) {
    throw new Error("Invalid Firebase sign-in token.");
  }

  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken })
    }
  );

  const data = await response.json();

  if (!response.ok || !data.users || !data.users[0]) {
    throw new Error("Firebase sign-in could not be verified.");
  }

  const user = data.users[0];
  const claims = decodeTokenPayload(idToken);

  if (!claims.auth_time ||
      Math.floor(Date.now() / 1000) - claims.auth_time > 900 ||
      claims.auth_time > Math.floor(Date.now() / 1000) + 60) {
    throw new Error("Please sign in to Firebase again with your new password.");
  }

  if (claims.sub !== user.localId ||
      claims.aud !== "campus-connect-16488") {
    throw new Error("Firebase account verification failed.");
  }

  return {
    uid: String(user.localId),
    email: String(user.email).trim().toLowerCase()
  };
}

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

async function hashPassword(password, salt) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    salt,
    iterations: 100000,
    hash: "SHA-256"
  }, key, 256);

  return toHex(bits);
}

export async function onRequestPost({ request, env }) {
  try {
    const body = await request.json();
    const newPassword = String(body.newPassword || "");

    if (newPassword.length < 8 || newPassword.length > 128) {
      return json({
        error: "Password must be 8 to 128 characters."
      }, 400);
    }

    const firebase = await verifyFirebaseIdToken(
      body.idToken,
      env.FIREBASE_API_KEY
    );

    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS student_firebase_links (
        student_id INTEGER NOT NULL UNIQUE,
        firebase_uid TEXT NOT NULL UNIQUE,
        email TEXT NOT NULL,
        linked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (student_id) REFERENCES students(id)
      )
    `).run();

    const linked = await env.DB.prepare(`
      SELECT students.id, students.email
      FROM student_firebase_links
      JOIN students
      ON students.id = student_firebase_links.student_id
      WHERE student_firebase_links.firebase_uid = ?
    `).bind(firebase.uid).first();

    if (
      !linked ||
      String(linked.email).trim().toLowerCase() !== firebase.email
    ) {
      return json({
        error: "This Firebase account is not linked to Campus Connect. Please log in normally first."
      }, 403);
    }

    const salt = crypto.getRandomValues(new Uint8Array(16));

    const passwordHash =
      toHex(salt) + ":" + await hashPassword(newPassword, salt);

    await env.DB.prepare(
      "UPDATE students SET password_hash = ? WHERE id = ?"
    ).bind(passwordHash, linked.id).run();

    return json({
      updated: true,
      message: "Your Campus Connect password has been updated successfully."
    });

  } catch (error) {
    return json({
      error: error.message || "Unable to update your password."
    }, 400);
  }
}
