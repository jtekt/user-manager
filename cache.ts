import { createClient, RedisClientType } from "redis";
import { userQueryIdentifierFields } from "./config";

export const { REDIS_URL } = process.env;

let client: RedisClientType | null = null;

export const init = async () => {
  if (!REDIS_URL) {
    console.log(`[Cache] REDIS_URL not set, skipping`);
    return;
  }

  console.log(`[Cache] Using redis at ${REDIS_URL}`);

  client = createClient({ url: REDIS_URL });

  client.on("error", (err: any) => console.log("Redis Client Error", err));

  await client.connect();
};

export const getUserFromCache = async (user_id: string) => {
  return getFromCache(`user:${user_id}`)
};

export const setUserInCache = async (user: any, field: string = "_id") => {
  const identifier = user[field];
  if (!identifier) return;
  return setInCache(`user:${identifier}`, JSON.stringify(user))
};

export const getFromCache = async (key: string) => {
  if (!client) return null;
  const value = await client.get(key);
  if (!value) return null;
  return { ...JSON.parse(value), cached: true };
};

export const setInCache = async (key: string, value: any) => {
  if (!client) return;
  return client.set(key, JSON.stringify(value), { EX: 60 * 60 * 12 });
};

// Loops all the cacheIdentifierFields and removes the user from cache
export const removeUserFromCache = (user: any) => {
  if (!client) return;
  return Promise.all(
    userQueryIdentifierFields.map((field) => {
      const identifier = user[field];
      if (identifier) return client!.del(`user:${identifier}`);
    })
  );
};
