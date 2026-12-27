function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store" }
  });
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

  return {
    uid: String(data.users[0].localId),
    email: String(data.users[0].email).trim().toLowerCase()
  };
}

async function hashToken(token) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token)
  );

  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function onRequestPost({ request, env }) {
  try {
    const body = await request.json();

    const firebase = await verifyFirebaseIdToken(
      body.idToken,
      env.FIREBASE_API_KEY
    );

    const cookie = request.headers.get("Cookie") || "";
    const match = cookie.match(
      /(?:^|;\s*)student_session=([a-f0-9]{64})(?:;|$)/
    );

    if (!match) {
      return json({ error: "Please log in to Campus Connect first." }, 401);
    }

    const tokenHash = await hashToken(match[1]);

    const student = await env.DB.prepare(`
      SELECT students.id, students.email
      FROM student_sessions
      JOIN students ON students.id = student_sessions.student_id
      WHERE student_sessions.token_hash = ?
      AND student_sessions.expires_at > ?
    `).bind(tokenHash, new Date().toISOString()).first();

    if (!student) {
      return json({ error: "Your session has expired. Please log in again." }, 401);
    }

    if (String(student.email).trim().toLowerCase() !== firebase.email) {
      return json({
        error: "The Firebase email does not match your Campus Connect email."
      }, 403);
    }

    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS student_firebase_links (
        student_id INTEGER NOT NULL UNIQUE,
        firebase_uid TEXT NOT NULL UNIQUE,
        email TEXT NOT NULL,
        linked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (student_id) REFERENCES students(id)
      )
    `).run();

    const existing = await env.DB.prepare(
      "SELECT firebase_uid FROM student_firebase_links WHERE student_id = ?"
    ).bind(student.id).first();

    if (existing && existing.firebase_uid !== firebase.uid) {
      return json({
        error: "This student account is already linked to another Firebase account."
      }, 409);
    }

    const other = await env.DB.prepare(
      "SELECT student_id FROM student_firebase_links WHERE firebase_uid = ?"
    ).bind(firebase.uid).first();

    if (other && String(other.student_id) !== String(student.id)) {
      return json({
        error: "This Firebase account is already linked to another student."
      }, 409);
    }

    await env.DB.prepare(`
      INSERT OR IGNORE INTO student_firebase_links
      (student_id, firebase_uid, email)
      VALUES (?, ?, ?)
    `).bind(student.id, firebase.uid, firebase.email).run();

    return json({
      linked: true,
      message: "Password recovery is now connected to your student account."
    });

  } catch (error) {
    return json({
      error: error.message || "Unable to connect password recovery."
    }, 400);
  }
}
