import { S3Client, PutObjectCommand, GetObjectCommand, HeadBucketCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { config } from "./config.js";

// Cloudflare R2 speaks the S3 protocol. Files are private; people reach them through short-lived signed links.
export const storageConfigured = () => !!(config.r2Key && config.r2Secret && config.r2Bucket && (config.r2Account || config.r2Endpoint));
let client: S3Client | null = null;
const s3 = () => (client ??= new S3Client({
  region: "auto",
  endpoint: config.r2Endpoint || `https://${config.r2Account}.r2.cloudflarestorage.com`,
  forcePathStyle: !!config.r2Endpoint,
  credentials: { accessKeyId: config.r2Key, secretAccessKey: config.r2Secret },
}));

export async function putFile(key: string, body: Buffer, mime: string) {
  await s3().send(new PutObjectCommand({ Bucket: config.r2Bucket, Key: key, Body: body, ContentType: mime }));
}
export async function getFile(key: string): Promise<Buffer> {
  const r = await s3().send(new GetObjectCommand({ Bucket: config.r2Bucket, Key: key }));
  return Buffer.from(await r.Body!.transformToByteArray());
}
export const signedUrl = (key: string, name?: string, seconds = 300) =>
  getSignedUrl(s3(), new GetObjectCommand({
    Bucket: config.r2Bucket, Key: key,
    ...(name ? { ResponseContentDisposition: `inline; filename="${name.replace(/["\\\r\n]/g, "_")}"` } : {}),
  }), { expiresIn: seconds });
export async function storageCheck(): Promise<{ ok: boolean; error?: string }> {
  try { await s3().send(new HeadBucketCommand({ Bucket: config.r2Bucket })); return { ok: true }; }
  catch (e: any) { return { ok: false, error: e?.name === "NotFound" ? "Bucket not found. Check R2_BUCKET." : e?.name === "Forbidden" || e?.$metadata?.httpStatusCode === 403 ? "Access denied. Check the R2 keys and that the token covers this bucket." : String(e?.message ?? e).slice(0, 200) }; }
}
