import createHttpError from "http-errors";
import { compare_password } from "../../utils/passwords";
import {
  get_auth_user,
  login_user_query,
  register_last_login,
} from "../../utils/users";
import { authenticateWithLdap } from "../../ldap";
import { Request, Response, NextFunction } from "express";
import { driver } from "../../db";
import {
  retrieve_jwt,
  verify_token,
  generate_token,
  verify_token_oidc,
  decode_token,
} from "../../utils/tokens";
import {
  JWT_EXPIRATION_TIME,
  OIDC_JWKS_URI,
  OIDC_IDENTIFIER_FIELD,
  OIDC_TOKEN_IDENTIFIER_FIELD,
  API_KEY_SERVICE_URL,
  API_KEY_IDENTIFIER_FIELD,
  oidcIdentifierCaseInsensitive,
} from "../../config";
import axios from "axios";
import createJwksClient from "jwks-rsa";
import {
  getFromCache,
  getUserFromCache,
  removeUserFromCache,
  setInCache,
  setUserInCache,
} from "../../cache";
let jwksClient: ReturnType<typeof createJwksClient> | null = null;

if (OIDC_JWKS_URI) {
  console.log(
    `[Auth] Initializing OIDC client with JWKS URI: ${OIDC_JWKS_URI}`,
  );
  jwksClient = createJwksClient({
    jwksUri: OIDC_JWKS_URI,
    cache: true,
    rateLimit: true,
  });
}

// NOTE: this is only used for login
const find_user_in_db = async (identifier: string) => {
  const session = driver.session();
  try {
    const query = `${login_user_query} RETURN properties(user) as user`;
    const { records } = await session.run(query, { identifier });

    if (!records.length)
      throw createHttpError(403, `User ${identifier} not found`);

    if (records.length > 1)
      throw createHttpError(500, `Multiple users identified as ${identifier}`);

    return records[0].get("user");
  } catch (error: any) {
    if (error.status) throw error;
    throw createHttpError(500, error);
  } finally {
    session.close();
  }
};

export const login = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    // Input parsing
    const { username, email_address, email, identifier, password } = req.body;
    const userIdentifier = username || email_address || email || identifier;

    if (!userIdentifier) throw createHttpError(400, `Missing user identifier`);
    if (!password) throw createHttpError(400, `Missing password`);

    // User query
    const user = (await find_user_in_db(userIdentifier)) as any;
    const { locked, password_hashed } = user;

    // Lock check
    if (locked) throw createHttpError(403, `Account is locked`);

    // Password check
    const promises = [
      compare_password(password, password_hashed),
      authenticateWithLdap(user.email_address, password),
    ];
    const result = await Promise.all(promises);
    const password_correct = result.some((i) => !!i);

    if (!password_correct) throw createHttpError(403, `Incorrect password`);

    const jwt = await generate_token(user);

    register_last_login(user);
    removeUserFromCache(user);

    delete user.password_hashed;

    res.send({ jwt, user });
  } catch (error) {
    next(error);
  }
};

const authenticateLegacyToken = async (token: string) => {
  const decodedToken = (await verify_token(token)) as any;
  const { user_id, token_id: tokenIdFromToken, iat } = decodedToken;
  if (!user_id) throw createHttpError(401, `Token does not contain user_id`);

  let user = await getUserFromCache(user_id);
  if (!user) {
    const query = `MATCH (user:User { _id: $_id }) RETURN properties(user) as user`;
    user = await get_auth_user(query, { _id: user_id.toString() });
    setUserInCache(user);
  }

  if (tokenIdFromToken !== user.token_id) {
    console.log(`[Auth] Token has been revoked for user ${user.email_address}`);
    throw createHttpError(401, `Token has been revoked`);
  }

  if (JWT_EXPIRATION_TIME && JWT_EXPIRATION_TIME !== "infinite") {
    const now = new Date().getTime() / 1000;
    if (now - iat > Number(JWT_EXPIRATION_TIME))
      throw createHttpError(401, `Token has expired`);
  }

  return user;
};

const authenticateOidcToken = async (token: string, kid: string) => {
  if (!jwksClient) throw createHttpError(401, `OIDC not configured`);

  const key = await jwksClient.getSigningKey(kid);
  const oidcUser = await verify_token_oidc(token, key.getPublicKey());

  let oidcIdentifier = oidcUser[OIDC_TOKEN_IDENTIFIER_FIELD];

  if (oidcIdentifierCaseInsensitive) {
    oidcIdentifier = oidcIdentifier.toLowerCase();
  }

  const oidcCacheKey = `user:oidc:${oidcIdentifier}`;

  let user = await getFromCache(oidcCacheKey);

  if (!user) {
    let query = `MATCH (user:User) WHERE user.${OIDC_IDENTIFIER_FIELD} = $identifier RETURN properties(user) as user`;

    if (oidcIdentifierCaseInsensitive) {
      query = `MATCH (user:User) WHERE lower(user.${OIDC_IDENTIFIER_FIELD}) = lower($identifier) RETURN properties(user) as user`;
    }

    user = await get_auth_user(query, { identifier: oidcIdentifier });
    setInCache(oidcCacheKey, user);
  }

  return user;
};

const authenticateApiKey = async (apiKey: string) => {
  if (!API_KEY_SERVICE_URL)
    throw createHttpError(401, `API key authentication not configured`);

  const { data } = await axios.post(`${API_KEY_SERVICE_URL}/validate`, {
    api_key: apiKey,
  });

  const { user_id } = data;
  if (!user_id)
    throw createHttpError(401, `API key validation returned no user_id`);

  let user = await getUserFromCache(user_id);
  if (!user) {
    const query = `
      MATCH (user:User)
      WHERE user.${API_KEY_IDENTIFIER_FIELD} = $identifier
      RETURN properties(user) as user`;
    user = await get_auth_user(query, { identifier: user_id.toString() });
    setUserInCache(user, API_KEY_IDENTIFIER_FIELD);
  }

  return user;
};

export const middlewareChain = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const apiKey = req.headers["x-api-key"] as string | undefined;

    if (apiKey) {
      res.locals.user = await authenticateApiKey(apiKey);
    } else {
      const token = retrieve_jwt(req, res) as string;
      const decoded = decode_token(token) as any;
      const kid = decoded?.header?.kid;
      res.locals.user = kid
        ? await authenticateOidcToken(token, kid)
        : await authenticateLegacyToken(token);
    }

    next();
  } catch (err) {
    next(err);
  }
};
