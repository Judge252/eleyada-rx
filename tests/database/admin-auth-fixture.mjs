// Disposable loopback Auth adapter. Real PostgreSQL and PostgREST enforce app authorization.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { Readable } from "node:stream";

export async function localAdminAuth(db, rest) {
  const publishable = "sb_publishable_" + randomBytes(24).toString("hex");
  const secret = "sb_secret_" + randomBytes(24).toString("hex");
  const sessions = new Map();
  const passwordSql = "extensions.crypt($2,extensions.gen_salt('bf',4))";

  const find = async id => (await db.pool.query(
    "select id,email,raw_app_meta_data as app_metadata,raw_user_meta_data as user_metadata,email_confirmed_at from auth.users where id=$1",
    [id],
  )).rows[0];
  const add = async (email, password, metadata = {}) => {
    const id = randomUUID();
    await db.pool.query("insert into auth.users(id,email,encrypted_password,raw_app_meta_data,email_confirmed_at) values($1,$3," +
      passwordSql + ",$4,now())", [id,password,email,metadata]);
    return find(id);
  };
  const startSession = async user => {
    const session_id = randomUUID();
    await db.pool.query("insert into auth.sessions(id,user_id) values($1,$2)",[session_id,user.id]);
    const access_token = rest.token({ sub:user.id,role:"authenticated",session_id });
    sessions.set(access_token, { session_id, id:user.id });
    return { access_token, token_type:"bearer", expires_in:3600, refresh_token:randomUUID(),user };
  };

  const server = createServer(async (req,res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const send = (status, content) => res.writeHead(status, {"content-type":"application/json"}).end(JSON.stringify(content));
    const denied = () => send(401,{ code:"invalid_credentials", message:"Invalid fixture credentials" });
    const token = req.headers.authorization?.replace(/^Bearer /,"");
    const session = sessions.get(token);
    try {
      if (url.pathname.startsWith("/rest/v1/")) {
        const upstream = new URL(url.pathname.slice("/rest/v1".length)+url.search,rest.base);
        const headers = { ...req.headers };
        delete headers.host;
        delete headers.connection;
        delete headers.apikey;
        if (!session) delete headers.authorization;
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : Readable.toWeb(req);
        const response = await fetch(upstream,{ method:req.method,headers,body,...(body && {duplex:"half"}) });
        res.writeHead(response.status,{"content-type": response.headers.get("content-type") ?? "application/json"});
        res.end(Buffer.from(await response.arrayBuffer()));
        return;
      }
      if (req.headers.apikey !== publishable && req.headers.apikey !== secret) return denied();
      let input = {};
      if (req.method === "POST" || req.method === "PUT") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        if (chunks.length) input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      }
      if (url.pathname === "/auth/v1/token") {
        const { rows } = await db.pool.query("select id from auth.users where email=$1 and encrypted_password=extensions.crypt($2,encrypted_password)",[input.email,input.password]);
        if (!rows[0]) return denied();
        return send(200,await startSession(await find(rows[0].id)));
      }
      if (url.pathname === "/auth/v1/user") return session ? send(200,await find(session.id)) : denied();
      if (url.pathname === "/auth/v1/logout") {
        if (session) await db.pool.query("delete from auth.sessions where id=$1",[session.session_id]);
        sessions.delete(token);
        return res.writeHead(204).end();
      }
      if (!url.pathname.startsWith("/auth/v1/admin/users") || req.headers.apikey !== secret) return denied();
      if (req.method === "POST") return send(200,await add(input.email,input.password,input.app_metadata));
      const id = url.pathname.split("/").pop();
      if (req.method === "PUT") {
        const client = await db.pool.connect();
        try {
          await client.query("begin");
          await client.query("update auth.users set encrypted_password=" + passwordSql + " where id=$1", [id,input.password]);
          await client.query("update auth.users set raw_app_meta_data=raw_app_meta_data||$2::jsonb where id=$1", [id,input.app_metadata]);
          await client.query("commit");
        } catch (error) {
          await client.query("rollback");
          throw error;
        } finally {
          client.release();
        }
      }
      const user = await find(id);
      return user ? send(200,user) : denied();
    } catch (error) {
      return send(400,{ code:error.code === "23505" ? "email_exists" : "fixture_error",message:"Fixture request failed" });
    }
  });
  await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { add,startSession,publishable,secret,base:"http://127.0.0.1:"+address.port,
    stop: () => new Promise(resolve => server.close(resolve)) };
}
