import { SignJWT } from "jose";
import crypto from "node:crypto";
import type {
  CollectionSlug,
  Endpoint,
  JsonObject,
  PaginatedDocs,
  PayloadHandler,
  PayloadRequest,
  RequestContext,
  TypeWithID,
  User,
} from "payload";
import { generatePayloadCookie, getFieldsToSign } from "payload";
import { addPayloadSessionToUser } from "./auth-sessions";
import { defaultCallbackExtractToken } from "./default-callback-extract-token";
import { defaultGetToken } from "./default-get-token";
import type { PluginOptions } from "./types";

export const createCallbackEndpoint = (
  pluginOptions: PluginOptions,
): Endpoint[] => {
  const handler: PayloadHandler = async (req: PayloadRequest) => {
    try {
      // /////////////////////////////////////
      // shorthands
      // /////////////////////////////////////
      const subFieldName =
        pluginOptions.subField?.name || pluginOptions.subFieldName || "sub";
      const authCollection = (pluginOptions.authCollection ||
        "users") as CollectionSlug;
      const collectionConfig = req.payload.collections[authCollection].config;
      const payloadConfig = req.payload.config;
      const callbackPath = pluginOptions.callbackPath || "/oauth/callback";
      const redirectUri = `${pluginOptions.serverURL}/api/${authCollection}${callbackPath}`;
      const useEmailAsIdentity = pluginOptions.useEmailAsIdentity ?? false;
      const excludeEmailFromJwtToken =
        !useEmailAsIdentity || pluginOptions.excludeEmailFromJwtToken || false;
      const onUserNotFoundBehavior =
        pluginOptions.onUserNotFoundBehavior || "create";
      const callbackExtractToken =
        pluginOptions.callbackExtractToken || defaultCallbackExtractToken;

      // /////////////////////////////////////
      // extract code from request
      // /////////////////////////////////////
      const code = await callbackExtractToken(req);

      // /////////////////////////////////////
      // beforeOperation - Collection
      // /////////////////////////////////////
      // Not implemented - reserved for future use

      // /////////////////////////////////////
      // obtain access token or id_token
      // /////////////////////////////////////
      let token: string;

      if (pluginOptions.getToken) {
        token = await pluginOptions.getToken(code, req);
      } else {
        token = await defaultGetToken(
          pluginOptions.tokenEndpoint,
          pluginOptions.clientId,
          pluginOptions.clientSecret,
          redirectUri,
          code,
          pluginOptions.pkceEnabled,
          req,
        );
      }

      if (typeof token !== "string") {
        throw new Error(`Invalid token response: ${token}`);
      }

      // /////////////////////////////////////
      // get user info
      // /////////////////////////////////////
      const userInfo = await pluginOptions.getUserInfo(token, req);

      // /////////////////////////////////////
      // ensure user exists
      // /////////////////////////////////////
      let existingUser: PaginatedDocs<JsonObject & TypeWithID>;
      if (useEmailAsIdentity) {
        if (typeof userInfo.email !== "string" || userInfo.email.length === 0) {
          throw new Error("Email not found in provider user info");
        }
        // Use email as the unique identifier. Payload lowercases and trims
        // the email of an auth collection on write, so the lookup has to do
        // the same to find a user whose provider email has capital letters.
        existingUser = await req.payload.find({
          req,
          collection: authCollection,
          where: { email: { equals: userInfo.email.toLowerCase().trim() } },
          showHiddenFields: true,
          limit: 1,
        });
      } else {
        const providerSubject = userInfo[subFieldName];
        if (
          typeof providerSubject !== "string" ||
          providerSubject.length === 0
        ) {
          throw new Error(`No ${subFieldName} found in provider user info`);
        }
        // Use provider's sub field as the unique identifier
        existingUser = await req.payload.find({
          req,
          collection: authCollection,
          where: { [subFieldName]: { equals: providerSubject } },
          showHiddenFields: true,
          limit: 1,
        });
      }

      let user = existingUser.docs[0] as User;
      if (!user) {
        if (onUserNotFoundBehavior === "error") {
          throw new Error(
            `User not found: ${useEmailAsIdentity ? userInfo.email : userInfo[subFieldName]}`,
          );
        } else if (onUserNotFoundBehavior === "create") {
          // Create new user if they don't exist
          // Generate secure random password for OAuth users
          userInfo.password = crypto.randomBytes(32).toString("hex");
          userInfo.collection = authCollection;
          const result = await req.payload.create({
            req,
            collection: authCollection,
            data: userInfo,
            showHiddenFields: true,
          });
          user = result as unknown as User;
        } else {
          throw new Error(
            `Invalid onUserNotFoundBehavior: ${onUserNotFoundBehavior}`,
          );
        }
      } else {
        // Update existing user with latest info from provider
        userInfo.collection = authCollection;
        const result = await req.payload.update({
          req,
          collection: authCollection,
          id: user.id,
          data: userInfo,
          showHiddenFields: true,
        });
        user = result as unknown as User;
      }

      // /////////////////////////////////////
      // beforeLogin - Collection
      // /////////////////////////////////////
      await collectionConfig.hooks.beforeLogin.reduce(
        async (priorHook, hook) => {
          await priorHook;

          const hookResult = await hook({
            collection: collectionConfig,
            context: req.context || ({} as RequestContext),
            req,
            user,
          });

          if (hookResult) {
            user = hookResult as User;
          }
        },
        Promise.resolve(),
      );

      // /////////////////////////////////////
      // login - OAuth2
      // /////////////////////////////////////
      const sid = await addPayloadSessionToUser({
        collectionConfig,
        req,
        user,
      });
      user.collection = authCollection;
      user._strategy = pluginOptions.strategyName;
      if (sid) {
        user._sid = sid;
      }

      const fieldsToSign = getFieldsToSign({
        collectionConfig,
        email: excludeEmailFromJwtToken ? "" : user.email || "",
        sid,
        user: user as PayloadRequest["user"],
      });

      const jwtToken = await new SignJWT(fieldsToSign)
        .setProtectedHeader({ alg: "HS256" })
        .setExpirationTime(`${collectionConfig.auth.tokenExpiration} secs`)
        .sign(new TextEncoder().encode(req.payload.secret));
      req.user = user as PayloadRequest["user"];

      // /////////////////////////////////////
      // afterLogin - Collection
      // /////////////////////////////////////
      await collectionConfig.hooks.afterLogin.reduce(
        async (priorHook, hook) => {
          await priorHook;

          const hookResult = await hook({
            collection: collectionConfig,
            context: req.context || ({} as RequestContext),
            req,
            token: jwtToken,
            user,
          });

          if (hookResult) {
            user = hookResult as User;
          }
        },
        Promise.resolve(),
      );

      // /////////////////////////////////////
      // afterRead - Fields
      // /////////////////////////////////////
      // Not implemented - reserved for future use

      // /////////////////////////////////////
      // generate and set cookie
      // /////////////////////////////////////
      const cookie = generatePayloadCookie({
        collectionAuthConfig: collectionConfig.auth,
        cookiePrefix: payloadConfig.cookiePrefix,
        token: jwtToken,
      });

      // /////////////////////////////////////
      // success redirect
      // /////////////////////////////////////
      return new Response(null, {
        headers: {
          "Set-Cookie": cookie,
          Location: await pluginOptions.successRedirect(req, jwtToken),
        },
        status: 302,
      });
    } catch (error) {
      // /////////////////////////////////////
      // failure redirect
      // /////////////////////////////////////
      return new Response(null, {
        headers: {
          "Content-Type": "application/json",
          Location: await pluginOptions.failureRedirect(req, error),
        },
        status: 302,
      });
    }
  };

  const path = pluginOptions.callbackPath || "/oauth/callback";

  return [
    { method: "get", path, handler },
    { method: "post", path, handler },
  ];
};
