# Apple In-App Purchase — setup

What has to exist outside the code before anything can be sold in the iPhone
app. The server side is done; everything below is work in App Store Connect and
in the server's settings.

Until all of it is finished **nothing is for sale on iPhone**. The server says so
to the app (`iosPurchases: false`), and the app then shows nothing paid at all.

The short version:

1. Sign the Paid Apps Agreement (bank and tax details).
2. Create 3 plans and 9 one-time products with exactly the ids below.
3. Create an In-App Purchase key and put it on the server.
4. Tell Apple our notification address.
5. Buy each kind of product once in TestFlight.
6. Switch it on in admin, put the Terms of Use link in the App Store listing, prepare
   two demo logins, and submit the app for review.
7. Right after the release, ask Apple for a real test message (step 9).

---

## 1. Agreements *(only the Account Holder can do this)*

App Store Connect → **Business** → sign the **Paid Apps Agreement**, and fill in
the bank account and tax forms. Until it says *Active*, the products below do not
load in the app, not even for testing. Apple can take a few days to check the
details.

## 2. The plans

App Store Connect → the app → **Subscriptions** → create one **subscription
group** called `Findernate plans`, and in it three **auto-renewable
subscriptions** with a duration of **1 month**:

| Level in the group | Reference name | Product ID (copy exactly) |
|---|---|---|
| 1 (highest) | Premium | `com.findernate.app.plan.premium` |
| 2 | Pro | `com.findernate.app.plan.pro` |
| 3 | Basic | `com.findernate.app.plan.basic` |

- **All three in the same group.** That is what lets a person hold one plan at a
  time and lets Apple handle moving up (at once, with money back for the unused
  days) and moving down (at the next renewal).
- **The order matters.** If Premium is not level 1, Apple treats an upgrade as a
  downgrade.
- **A product ID can never be changed or used again**, not even after deleting the
  product. A typing mistake means a new product and a change in the code.
- **Leave Family Sharing off.** A plan belongs to one business account, and Apple
  does not let you switch Family Sharing off again.
- **Prices**: see "The prices" below. The app always shows Apple's price, with tax
  included, never ours.
- Each plan also needs a display name and description, and a screenshot for the
  reviewer.

**Recommended:** the app → **Subscriptions** → **Billing Grace Period** → 16 days,
for Production and Sandbox. If a renewal payment fails, the person keeps the plan
while Apple tries the card again. Without it the plan stops the same day.

## 3. The one-time products

App Store Connect → the app → **In-App Purchases** → create these nine:

| What it is | Product ID (copy exactly) | Type to choose |
|---|---|---|
| Ad, 1 day | `com.findernate.app.ad.1day` | Consumable |
| Ad, 3 days | `com.findernate.app.ad.3days` | Consumable |
| Ad, 7 days | `com.findernate.app.ad.7days` | Consumable |
| Ad, 15 days | `com.findernate.app.ad.15days` | Consumable |
| Ad, 30 days | `com.findernate.app.ad.30days` | Consumable |
| Product listing, 30 days | `com.findernate.app.listing.30days` | Consumable |
| Product listing, 60 days | `com.findernate.app.listing.60days` | Consumable |
| Findernate Plus, 30 days | `com.findernate.app.plus.30days` | **Non-Renewing Subscription** |
| Business re-verification | `com.findernate.app.rekyc` | Consumable |

Note `1day` without an s, and `rekyc` without an underscore.

Goods and services in the real world (the online store, orders between people) are
not in this list on purpose. Apple does not allow its purchases for those; they
stay on Cashfree on every phone.

### The prices

Decided on 24 December 2026: **the same as on Android, and India only** to start with.
What people pay in the end, tax included:

| Product | Price | Where it comes from |
|---|---|---|
| Basic, a month | ₹9 | Google Play |
| Pro, a month | ₹19 | Google Play |
| Premium, a month | ₹29 | Google Play |
| Ad, 1 / 3 / 7 / 15 / 30 days | ₹118 / ₹354 / ₹826 / ₹1,770 / ₹3,540 | ₹100 a day + 18% GST |
| Product listing, 30 / 60 days | ₹116.82 / ₹175.82 | the server's standard prices + 18% GST |
| Business re-verification | ₹118 | the server's standard price + 18% GST |
| Findernate Plus | none yet | leave the product out until it has one |

- Google Play sells only the plans. Ads, listings and re-verification are paid on the
  website by Android users as well, so those prices come from the server. **Compare them
  with the admin panel first**: a price changed there counts, not the one in this table.
- Apple only offers prices from its own list. If one of these is not on it, ask the
  owner which price to take instead of choosing one.
- App Store Connect asks for one country's price and works out the others. Choose
  **India** as the base, and make the app and the products available in India only.
- A price changed later in admin does not change Apple's. Change both.

## 4. The key for the server

The server has to ask Apple whether a purchase is real, and needs a key for it.

1. App Store Connect → **Users and Access** → **Integrations** → **In-App
   Purchase** → **Generate In-App Purchase Key**.
2. Download the `.p8` file. **It can be downloaded only once.** Keep a copy in a
   safe place.
3. Note the **Key ID** beside it and the **Issuer ID** at the top of the page.

> This key is a secret. This repository is public, so the file, its contents and
> its base64 form must never be committed, pasted into an issue or put in a test.
> If it ever leaks, revoke it on the same page and make a new one.

Use a key from the *In-App Purchase* page. A key from *App Store Connect API* looks
the same and is refused.

## 5. Settings on the server

Add these to the backend's environment (Coolify), then restart it:

| Variable | Needed | What to put |
|---|---|---|
| `APPLE_APP_ID` | yes | The app's number: App Store Connect → the app → **App Information** → *Apple ID*. Digits only. |
| `APPLE_IAP_ISSUER_ID` | yes | The Issuer ID from step 4 |
| `APPLE_IAP_KEY_ID` | yes | The Key ID from step 4 |
| `APPLE_IAP_PRIVATE_KEY` | yes | The contents of the `.p8` file, or base64 of it on one line (safer) |
| `APPLE_BUNDLE_ID` | no | Only if the app's bundle id is not `com.findernate.app` |
| `APPLE_SANDBOX_MODE` | no | Who may use test purchases: `all` (default), `testers` or `off`. See step 7 |
| `APPLE_SANDBOX_TESTERS` | no | User ids separated by commas, for `testers` |
| `ADMIN_ALERT_EMAIL` | strongly advised | Where the server writes when somebody has paid and got nothing (see "When a person has to look") |

To get base64 on one line, on a Mac:

```bash
base64 -i AuthKey_XXXXXXXXXX.p8 | tr -d '\n'
```

If some of the four are set but not all, the server log says which one is missing
(`[Apple] In-App Purchase is not set up: ...`). It never prints a value.

The server must be able to reach `api.storekit.apple.com` and
`api.storekit-sandbox.apple.com` (https), and `ocsp.apple.com` over plain http
(port 80), where Apple says whether its certificates are still good.

`NODE_ENV` must be `production` on the live server. `APPLE_ALLOW_XCODE_ENV` is for a
developer's own machine and must not be set there.

## 6. The notification address

Apple renews plans by itself and tells the server afterwards. The same goes for
failed payments, cancellations and refunds. Without this step a paid plan would
run out after a month although the person is still paying.

App Store Connect → the app → **App Information** → scroll to **App Store Server
Notifications**. Enter the same address twice, for **Production** and for
**Sandbox**, and choose **Version 2** both times:

```
https://apis.findernate.com/api/v1/subscription/apple/notification
```

There is no password in it. Every message is signed by Apple, and the server
checks that signature.

To see that Apple reaches the server, run this **on the server** (Coolify → the
backend → Terminal). It asks Apple to send a test message and says what became of it:

```bash
node scripts/apple-test-notification.mjs sandbox
```

## 7. Testing

Purchases in **TestFlight**, and by Apple's reviewers, happen in Apple's
*sandbox*: everything works, nobody pays. They go to the same live server, which
marks them as `Sandbox` and leaves them out of the revenue figures.

`APPLE_SANDBOX_MODE` decides who may use them. Leave it on `all` until the app is
approved, because the reviewer has to be able to buy. After that you can set
`testers` and list your own accounts, so that nobody else can get a free plan with
a test build. Put it back to `all` for each review.

Good to know:

- Use a test account **without** a running plan. A test plan takes the place of the
  account's plan exactly as a real one would.
- Real users never see an ad that was bought in a test. Only its owner sees it in the
  feed, as long as that account has no plan and no Findernate Plus (both hide all ads).
  A listing bought in a test says that it is active, but brings the post to nobody new.
- A test plan never stands in anybody's way. Another tester with another Sandbox
  Apple Account can buy on the same Findernate account, and so can somebody who pays
  real money on the website or in Google Play.
- In TestFlight a monthly plan renews once a **day**, up to 6 times. With a Sandbox
  Apple Account (App Store Connect → Users and Access → Sandbox) it renews every
  **5 minutes**, up to 12 times, and you can choose to let payments fail.
- Apple sends sandbox notifications **once**. If the server was restarting at that
  moment, the change shows when the app is next opened.
- New products can take up to an hour to appear.

### Checklist

- [ ] The server log has no line starting with `[Apple] In-App Purchase is not set up`.
      It is not written at the start but when the settings are first used, so call
      `GET /platform-payments/config` once (signed in) before you look
- [ ] Buy Basic: the plan is active at once, `GET /subscription/status` shows
      `source: app_store` and `autoRenew: true`
- [ ] Move up to Premium: it is active at once
- [ ] Move down to Pro: Premium stays, and the screen says when Pro starts
- [ ] Close the app right after paying and open it again: the plan is active
- [ ] Wait for a renewal with the app closed: the end date has moved. This proves
      the notification address works **for test purchases**. A wrong `APPLE_APP_ID`
      does not show here, nor anywhere else in this list; step 9 finds it
- [ ] Turn renewal off (for a test purchase: iPhone Settings → **Developer** →
      **Sandbox Apple Account** → Manage): the plan stays until its date, and a
      notice says it will not renew
- [ ] Let it run out: the account is on Free
- [ ] Sandbox account set to fail payments: with a grace period the plan stays,
      without one a notice says the payment failed
- [ ] Buy an ad, a listing, Plus and re-verification: each one works once, and can
      be bought a second time
- [ ] Sign in to another Findernate account on the same iPhone: the first account's
      purchases do not appear there
- [ ] With a plan from Google Play that renews: the app says so and does not open
      Apple's payment sheet

## 8. Switching it on

Before you do, all of this has to be true:

- [ ] The Paid Apps Agreement is *Active*
- [ ] All 12 products exist, with prices, texts and review screenshots
- [ ] The four required server settings are set, and the server was restarted
- [ ] The notification address is entered for Production **and** Sandbox, Version 2
- [ ] The checklist above passed in TestFlight
- [ ] `ADMIN_ALERT_EMAIL` is a mailbox somebody reads
- [ ] `APPLE_APP_ID` was compared once more with App Store Connect → the app → **App
      Information** → *Apple ID*
- [ ] Findernate Plus: its price is set in admin (`PLUS_PLAN_PRICE`). Without one it
      cannot be bought on any platform, and then its product stays out of the
      submission (see below)
- [ ] `PLANS_COMING_SOON` is empty in Coolify. A plan that is held back there is not
      shown on iPhone, and Apple refuses a product that its reviewer cannot find. If a
      plan has to stay held back, leave its product out of the submission
- [ ] The Terms of Use link is in the App Store listing (see below)
- [ ] The two demo logins exist (see below)

Then set the admin setting `IOS_PURCHASES_ENABLED` to `true`. The first time:

```
POST /api/v1/admin/settings    { "key": "IOS_PURCHASES_ENABLED", "value": true }
```

and later on or off with:

```
PUT /api/v1/admin/settings/IOS_PURCHASES_ENABLED    { "value": false }
```

It takes up to a minute on the server, and reaches a phone the next time the app
asks. Switching it off stops new sales only. People who have paid keep what they
bought, and a payment that is still being confirmed is still confirmed.

**Then submit the app for review**, with the switch on: the reviewer uses this
server and has to see something to buy. For the first release add the products to
the same submission as the app version (at least one of each type has to come with
a new version).

### The Terms of Use link

Apple requires a link to the Terms of Use in the listing of every app that sells
subscriptions, besides the links inside the app. App Store Connect → the app → the
version → **Description**, as the last line:

```
Terms of Use: https://findernate.com/terms
```

(Or App Information → **License Agreement** → a custom agreement.) The privacy
address belongs in **App Privacy** → Privacy Policy URL:
`https://findernate.com/privacy-policy`.

Open both pages first, without signing in. Both have to load, and neither may
describe another way to pay for plans or ads.

### The two demo logins

Apple's reviewer has to find **every** product that is submitted, and no single
account sees all of them. The app's own guide (`IOS_APP_STORE_SUBMISSION.md` in the
app repository) means the same two:

1. **Business login**: a business account with a finished business profile, at least
   one photo post to advertise, **no plan**, and **locked details**. To lock them:
   Settings → Business → KYC Verification → "Email me my details to confirm", then
   "Confirm details" in that email. Paying for re-verification unlocks them, so do
   this again before the next review.
2. **Personal login**: a personal account that is **already Aadhaar verified** and has
   at least one product post. A reviewer cannot do that check: it needs a code sent to
   the phone of the person whose Aadhaar it is.

App Store Connect has fields for one login (App Review Information). Put the business
login there and the personal one in the notes. Never write a password into a file of
this repository: it is public.

Where each of the 12 products is (Settings: Profile tab → the gear):

| Product | Login | In the app |
|---|---|---|
| Plans Basic, Pro, Premium | business | Settings → Account → Subscription |
| Ads for 1, 3, 7, 15, 30 days | both | Settings → Orders & selling → Advertise → Create an ad |
| Listings for 30, 60 days | personal | Settings → Orders & selling → Sell a product (listing) |
| Business re-verification | business | Settings → Business → KYC Verification, under "Details locked" |
| Findernate Plus, 30 days | both | Settings → Account → Findernate Plus (no ads) |

**Leave Findernate Plus (`com.findernate.app.plus.30days`) out of the submission until
it has a price** in admin (`PLUS_PLAN_PRICE`). Without one the app does not show it,
and Apple refuses a product that its reviewer cannot find. Add it with a later version.

### Text for the review notes

Fill in the personal login, and leave out the last product if it is not submitted:

```
Most content can be seen without signing in.

There are two demo accounts, because no single account sees every In-App
Purchase:
1. Business account: in the sign-in fields above.
2. Personal account: <user name> / <password>. It has already passed the Aadhaar
   check (an Indian government ID, with a code sent to the holder's phone),
   which a reviewer cannot do.

Where to find the In-App Purchases (Settings: Profile tab, then the gear):
- Basic, Pro, Premium: account 1, Settings > Account > Subscription.
  "Restore purchases" is at the end of that page.
- Ads for 1, 3, 7, 15 and 30 days: Settings > Orders & selling > Advertise >
  Create an ad. Choose the number of days, then pay.
- Listings for 30 and 60 days: account 2, Settings > Orders & selling > Sell a
  product (listing).
- Business re-verification: account 1, Settings > Business > KYC Verification,
  under "Details locked". It unlocks confirmed business details for changes, so
  it can be bought once until they are confirmed again.
- Findernate Plus, 30 days without ads: Settings > Account > Findernate Plus.

Physical products and services between people are paid outside In-App Purchase
(guideline 3.1.3(e)).
```

## 9. Right after the release

`APPLE_APP_ID` is only checked in **real** messages from Apple. With a wrong number
every test passes and people can buy, but all real messages are refused: the server
does not hear about renewals, and an ad or Plus goes on after Apple has given the money
back. So as soon as the app is in the App Store, run this on the server (Coolify → the
backend → Terminal):

```bash
node scripts/apple-test-notification.mjs production
```

- *Works: Apple sent the message and this server accepted it.* Done.
- *... the server refused the message*: put the right number into `APPLE_APP_ID` and
  restart. Apple repeats what it could not deliver for about six days.
- *HTTP 401*: the key, the key id or the issuer id is wrong. Before the release it can
  also mean that Apple does not answer for this app in production yet.

Should a real message ever be refused because of that number, the server also writes one
email to `ADMIN_ALERT_EMAIL`.

---

## What happens when…

A user has one plan at a time, whichever way it was bought.

| The user… | Apple | Findernate |
|---|---|---|
| moves up (Basic → Premium) | Charges now, refunds the unused days | The new plan is active at once |
| moves down (Premium → Basic) | Changes at the next renewal, and may charge for it up to a day early | Premium stays until its date, which the app shows. Basic starts then, at the latest in the following night |
| turns renewal off | Nothing more is charged | The plan stays until its end date, then Free. Reminders 7, 3 and 1 days before |
| has a payment that fails | Tries again for up to 60 days | Keeps the plan during the grace period. After it, or without one: "on hold", Free until it works. The website sells no plan meanwhile, unless they turn renewal off |
| gets a refund from Apple | Tells us | The plan ends. An ad or listing stops, Plus loses 30 days. If a website month was added to the end of the App Store plan, the part of Apple's time that was left comes off. If Apple takes the refund back, it is given back |
| has a Google Play plan that renews, or one that is on hold or paused there | – | The app refuses before Apple charges |
| has a website plan | – | May buy. The App Store plan takes over when the app hands the purchase in, which it does right after paying. Apple's message alone does not replace a plan that was paid for |
| buys on the website, or in Google Play, while an App Store plan renews | – | Refused, so that nobody pays twice |
| uses one iPhone for two Findernate accounts | Has one plan per Apple Account | The plan belongs to the account that bought it. Changing it from the other account moves it there |
| deletes the Findernate account | Goes on charging until renewal is turned off | We cannot stop it from here. The app says so before deleting |

## When a person has to look

Apple never gives money back because we ask, so the server refuses *before* the
payment whenever it can. In the few cases it cannot, it writes one email per
purchase to `ADMIN_ALERT_EMAIL`:

- **"A user is paying for two plans"**. The email says which of these it is:
  - They bought in the iPhone app while another plan still renews (for example on a
    second Apple Account). Nothing was switched on. When the older plan stops
    renewing, the new one starts by itself the next time they open the app.
  - Apple charged by itself (a renewal, or a failed payment that has worked after all)
    while another plan they have paid for is running.
  - Google Play charged again for a plan that was on hold there, beside an App Store
    plan.
- **"Somebody paid and has not got it yet"**: an ad, listing, Plus or re-verification was
  paid for (on any platform) and could not be given for half an hour. The server tries
  again every ten minutes for two days, and its log says why it fails.
- **"App Store notifications are being refused: check APPLE_APP_ID"**: see step 9.
- **"An App Store payment could not be used"**: an ad or listing was paid for but no
  longer exists. When they create one of the same length, the payment is used for it.
- **"An App Store purchase is not linked to an account"**: bought outside the app, for
  example with an offer code.

If the person wants the money back instead, they ask Apple at
<https://reportaproblem.apple.com>. When Apple agrees, we are told automatically.
The same goes for an ad or listing that you stop in admin: money that was paid
through Apple can only be given back by Apple. The buyer of an ad is told so in the
notice.

---

## For developers

| Piece | File |
|---|---|
| Keys, signatures, environments, questions to Apple | `src/config/appStore.config.js` |
| Apple's root certificates (checked against their SHA-256 when loaded) | `src/config/apple/` |
| Product ids | `src/constants/appStoreProducts.js` |
| Rules without network or database | `src/utils/appStore.rules.js` |
| Plans: endpoints, placing a purchase, notifications | `src/controllers/subscription/appStore.js` |
| Asking Apple about a plan we know, and which answers count | `src/controllers/subscription/appStoreStatus.js` |
| Shared with Cashfree and Google Play | `src/controllers/subscription/activation.js` |
| Ads, listings, Plus, re-verification, refunds | `src/controllers/platformPayments.controllers.js` |
| What notices say, and what an iPhone's banner may say | `src/utils/subscriptionNotice.utils.js` |
| Tests | `test/unit/apple-*.test.js` (`apple-routes.test.js` asks through the routers, as the app does) |
| Does Apple reach us? | `scripts/apple-test-notification.mjs` |

### Endpoints

All under `/api/v1`, and all need a signed-in user except the notification.

| Endpoint | Body | Answer (`data`) |
|---|---|---|
| `POST /subscription/apple/precheck` | `{ plan }` | `{ allowed, reason, message, productId }`. `reason` is null, `disabled`, `not_business`, `coming_soon` or `google_play_renews` |
| `POST /subscription/apple/verify` | `{ signedTransaction }` | The same fields as `google-play/verify`. `subscription.pendingPlan` is set when a change is booked for the end of the period. `ignored: true` when the current plan was kept. `paymentId` is always null |
| `POST /subscription/apple/sync` | – | `{ reconciled }`. 6 calls a minute per user, shared with Google Play's |
| `POST /subscription/apple/notification` | `{ signedPayload }` | From Apple only |
| `POST /platform-payments/:kind/apple/precheck` | `{ refId? }` | `{ allowed, message, productId }` |
| `POST /platform-payments/:kind/apple` | `{ refId?, signedTransaction }` | `{ paid: true, kind, refId }` |
| `GET /platform-payments/config` | – | Now also `iosPurchases` and `appleProducts` |

`signedTransaction` is StoreKit 2's `jwsRepresentation`. The buyer is read from the
transaction's `appAccountToken`, never from the request: the app packs the 24
character user id into a UUID (`userIdToAppAccountToken`).

### What the status codes mean

Apple does not hand a finished consumable back, so the app must not finish a
purchase that was real and has not been used.

| Status | Meaning | The app |
|---|---|---|
| 200 | Confirmed, or known already | finishes it |
| 400 | Can never be used: refunded, ended, not signed by Apple, or a test purchase that is not accepted here | may finish it |
| 403 | Another account's, or not a business account | keeps it open |
| 409 | Paid, but cannot be used yet | keeps it open |
| 502, 503 | Apple could not be asked, is behind, or is not set up; or the item could not be given yet | keeps it open and tries again soon |

`errors.errorCode` says which case it was: `APPLE_REFUNDED`, `APPLE_ENDED`,
`APPLE_PAYMENT_FAILED`, `APPLE_NOT_VERIFIED`, `APPLE_SANDBOX_REFUSED`,
`APPLE_OTHER_ACCOUNT`, `NOT_BUSINESS`, `APPLE_NO_ACCOUNT`, `APPLE_WRONG_PRODUCT`,
`GOOGLE_PLAY_RENEWS`, `APPLE_OTHER_SUBSCRIPTION`, `APPLE_NOTHING_TO_PAY_FOR`,
`NOTHING_TO_PAY_FOR`, `APPLE_QUANTITY`, `APPLE_UNREACHABLE`, `NOT_GIVEN_YET`.
`errors` is an object, never a list.

To Apple the notification endpoint answers 200 (done, or nothing can ever be done
with it), 400 (no message, or far longer than one), 403 (not signed by Apple for this
app) or 500 (please repeat). Apple repeats a production notification up to five times
over about six days.

### Rules worth knowing before changing anything

- **A signature proves a purchase is genuine, not that it is still true.** Every
  decision is made from Apple's current answer about the subscription or the
  transaction, never from what was posted.
- **Production first, then the sandbox**, and only when the library says the
  environment differs. For notifications "wrong app" counts too: Apple leaves the
  app's number out of sandbox notifications, and the library checks the number
  before the environment.
- **`Xcode` and `LocalTesting` are signed by nobody.** They are accepted only when
  `NODE_ENV` is not `production` and `APPLE_ALLOW_XCODE_ENV` is `true`.
- **"Paid" means given.** For ads, listings, Plus and re-verification `fulfilledAt` is
  written after the item was given, `refunded` after it was taken back, and only
  `fulfilledAt` may lead to an answer of `paid: true`: the app then finishes the
  purchase, and a finished consumable is gone. Every step can be repeated, so whoever
  comes next finishes what a stopped server left (`withPurchase` in
  `platformPayments.controllers.js`). The website and Google Play share this.
- **One id for life.** `appleOriginalTransactionId` stays the same through renewals,
  upgrades and downgrades, so it cannot tell an old answer from a new one. The date
  the period was bought does (`startDate`), and within one period the moment we asked
  Apple (`appleAskedAt`): requests overlap, and the slowest one must not have the last
  word. Every write checks that the row is still the one it was decided on.
- **Apple's answer can be older than the purchase.** When the app or a notification
  carries a newer period than the answer is about, that is "try again" (502 to the app,
  500 to Apple), never "this plan has ended" (`answerIsBehind`). The same goes for a
  refund that a notification brings and Apple's answer does not know yet.
- **The purchase says whose it is, and the phone writes that.** Account ids are public, so
  a changed app can buy a plan in somebody else's name. That is why a notification alone
  never replaces a plan that was paid for (`handedIn` in `appStore.js`).
- **Apple charges for the next period during the last 24 hours of this one**, and dates
  it from the day it begins. Two consequences: a downgrade that is charged early waits
  for its day (`'later'` in `placeApplePurchase`), and a start date that lies ahead must
  not make a real upgrade look older than the renewal before it (`startDate` and
  `beginsAt` in `readAppleSubscription`).
- **A plan that has ended is only switched on again after asking Apple once more.**
  Around a refund several notifications arrive at once, and an answer that was
  already on its way must not undo it.
- **What is not from Apple costs little.** Anybody can post to the notification address,
  and Apple's library takes a message apart before it can say that nobody signed it. So
  text longer than 100 KB is refused unread, the address is limited per sender, and what
  could not be verified gets one line a minute in the log.
- **An answer of Apple's certificate server that makes no sense is not a forgery.** The
  library reports both in the same way; `signedByApple` in the config tells them apart by
  checking everything else.
- **Two unique indexes** on `PlatformPurchase` make one transaction pay once and one
  ad or listing be paid by one transaction. Mongoose builds them when the server
  starts. Nobody has looked at the production database to confirm it: check once
  after the first deploy with `db.platformpurchases.getIndexes()`.
- `@apple/app-store-server-library` is pinned to exactly **3.1.0**. It depends on
  `jsrsasign`, which its author no longer maintains; look at this when updating.

### Known limits

- Whether a different Apple Account already pays for this user's plan cannot be seen
  before the payment. That case is refused afterwards, with an email to the owner.
- Somebody with a changed app can pay for a plan in the name of an account that has none.
  That account then has the plan, and cannot buy another one for as long as the other
  person keeps paying. It costs them real money every month. If anybody ever reports
  it, the subscription row has to be cleared by hand.
- A refund that Apple decides in the very moment in which the app hands a purchase in for
  the first time is missed, and the ad then runs for free.
- A refund of a re-verification fee is recorded, but the business details are not
  locked again: they may have been changed and sent in since.
- We do not send Apple "consumption information" when it is deciding on a refund.
- Offers, offer codes and family sharing are not used.
