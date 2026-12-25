# What this release changes on the server (for the first iPhone release)

Apple looks at how an app deals with other people's content, with phone numbers and with
deleted accounts. This release does the server's part of that. The payments for iPhones are a
separate change and have their own document.

Nothing has to be changed in the database by hand, and no new password or key is needed.
Older app versions and the website keep working.

The settings named below are admin settings, like the listing fees. If the admin panel does not list
one yet, it is added once with `POST /api/v1/admin/settings` and `{ "key": ..., "value": ... }`, and
changed after that with `PUT /api/v1/admin/settings/<key>` and `{ "value": ... }`. A change takes
effect within a minute.

## 1. A phone number is no longer needed to sign up

- When the sign-up code goes by email, the phone number may be left out. With SMS it is needed,
  as before.
- The number of a **new** account is hidden on the profile until its owner shows it
  (Settings > Privacy & safety). Accounts from before this release keep what they have.
- Without a number the account simply has none. Its owner can add one in Settings. Opening a
  business still asks for a verified number, and guest checkout is unchanged.
- The apps see `signup-phone-optional` in the server's list of capabilities when they may leave
  the number out.

**To undo:** there is no switch. The website and the Android app go on sending a number.

## 2. Text that may not be posted

Before something is stored that other people can read, the server looks for severe words and
phrases: sexual content about minors, pornography and sexual services, hate slurs, threats, and
telling somebody to kill themselves. In English and Hindi (both scripts), and a few in Kannada and
Tamil. Ordinary swearing is not stopped.

- **Checked:** posts, vibes and notes with all their details, products, services, polls, story
  captions and stickers, story questions and answers, comments, reviews, names, user names, bios,
  business pages, ads, group names, payment links. **Not checked:** private messages.
- The answer is HTTP 400 with `errors.errorCode = "CONTENT_NOT_ALLOWED"` and `errors.field`. The
  person reads: "This can't be posted because it contains words that are not allowed on
  Findernate. Please change the text."
- When something is edited, only what the edit adds counts. An old post with such a word can still
  be corrected.
- If the check itself fails, posting goes on.
- What people searched for is offered to others as a suggestion. Searches with such words are
  left out there.

| Setting | Without it | What it does |
| --- | --- | --- |
| `CONTENT_FILTER_ENABLED` | on | `false` switches the check off at once |
| `CONTENT_FILTER_EXTRA_WORDS` | empty | a list of words or phrases to refuse as well |
| `CONTENT_FILTER_ALLOWED_WORDS` | empty | a list of words or phrases that are never a reason to refuse |

Nothing in the last list allows sexual content about minors. Posts against it ("Report child
pornography", "... is a crime") pass by themselves.

Of one field, the first 50,000 characters are read. Nobody writes that much, and it keeps one request
from slowing down the server for everybody.

If somebody writes that an ordinary word was refused: add it to `CONTENT_FILTER_ALLOWED_WORDS`
right away, and tell a developer, who adds the sentence to `test/unit/data/harmless-texts.js`.

The word list is in this repository, which anybody can read. Words that should stay private belong
in `CONTENT_FILTER_EXTRA_WORDS`.

## 3. "End-to-end encrypted" only where it is true

`e2eeIndicator` was `true` for every one-to-one chat. It is now only `true` in a chat that really is
encrypted. Wherever the website or an older app shows its note by this field, the note disappears
from ordinary chats. `E2EE_INDICATOR = false` can still hide it everywhere; `true` can no longer show
it where it is not so.

## 4. Deleting an account deletes the person's files

Until now the rows went and the files stayed in storage, where anybody with the link could still
open them, identity documents included.

The links are written to a list before the account is deleted. About ten minutes later a job starts
to remove the files, 500 every five minutes at most. If the storage does not answer it tries again,
later and later, in the end once a day, and after about three days it writes an email to the admin
(once a week at most).

**One rule decides about every file: it is only removed when nothing links to it any more.**

| Deleted | Kept |
| --- | --- |
| Profile, posts, vibes, stories, comments, likes, drafts, and what was in the Bin | Orders with names, addresses and proofs, money held for orders, payment links that were paid, payments and invoices for ads, listings and Findernate Plus |
| Photos, videos, covers and thumbnails of all of these, and the first versions of pictures that were converted in July 2026 | The product pictures and proof photos and videos of an order |
| The profile picture | A review, which belongs to its order. It stays on the seller's page, without the name |
| Messages, with voice messages, pictures and files, also encrypted ones | The conversation itself for the other person, with their own messages |
| The business page with its logo, verification documents, bank details and payment QR code | Files in a message that was reported, until the report is closed |
| Ads with their pictures, saved sounds and collections, profile visits, answers to stories, results of the video editor | The picture of a group that still has members |
| Phones registered for notifications, encryption keys and their backup | The audio of a vibe that somebody else used, without the name and the picture |
| The record of a business plan, as before. The payment company, Google or Apple keeps the payment | Reports about this person, the call list of the other person, and which version of the terms was accepted when (without IP address and device) |
| Reports this person made | A photo or file somebody else sent on, as long as they have it, and the card of a post that was shared in their chat |

Not removed, because nothing says whose they are: files that were uploaded and never used for
anything, and files that older versions of this server left behind when something was deleted. The
delivery network may show a file it has in its cache for a while longer to somebody who has the
exact link. How long is set in the storage provider's panel.

An account that an **admin** deletes is only locked, as before. Its rows and files stay.

| Setting | Without it | What it does |
| --- | --- | --- |
| `ACCOUNT_FILE_REMOVAL_ENABLED` | on | `false` stops removing files. The list is kept, and the job goes on when it is `true` again |

A removed file cannot be brought back.

## 5. Calls on an iPhone

- An iPhone that is closed or locked now shows a banner with the caller's name and "Incoming voice
  call" or "Incoming video call", with the app's own ringtone. It is not delivered any more after 45
  seconds.
- When the call was missed, declined or answered, or the caller lost the connection, one quiet line
  takes the place of that banner.
- **On all phones:** a call goes on ringing when the phone that is called has just lost its connection
  to the server, for example because it was locked. Until now the server ended such a call after 20
  seconds. A call nobody answers is closed as missed after a minute or two, as before.
- The icon of the app no longer gets a fixed "1".
- Android phones and the website get exactly the same notifications as before. A test compares every
  kind with the old one.

**To undo:** there is no switch. Apart from the point about all phones, it only concerns phones that
registered as iPhones.

## 6. Reports

- One person can now report several things of the same account, for example two different messages,
  each of them once. The apps name the thing in the first line of the description, and the admin
  panel shows that line as before.
- Three **people** put an account or a post in the queue, not three reports by one person. One
  report about child safety is enough, as before.
- `GET /api/v1/admin/reports?reason=childSafety` lists the reports about child safety. The filter did
  not know that reason.
- New: an email to the admin when there are new reports, at most once an hour, with numbers only. It
  goes to `ADMIN_ALERT_EMAIL`, or to `SUPPORT_EMAIL` if that is not set. Without either there is no
  email.

At the first start the server replaces one index of the reports by itself. If that fails there is a
line in the log, and a second report about the same account is refused as before.

## 7. Payments for business plans

The payment for a business plan is now recognised only by the exact name of the order that the server
gave it. Nothing changes for anybody who buys a plan on the website, and orders with the earlier plan
names (Small Business, Corporate) are still accepted. App store purchases are not affected.

**To undo:** there is no switch.

## After it is live

1. The log shows no `[content-filter] the check ... failed`, no `[file-removal] run failed` and no
   `[reports] ... failed`.
2. Write a comment "nice saree": it appears. Write one with a word from the list: it is refused, and
   the text stays in the box.
3. The first email about reports counts every report that is still open, also old ones.
4. Sign up with an email address and no phone number. Look at that profile from another account: no
   number.
5. Open an ordinary chat on the website: no lock. Open an encrypted one: the lock is there.
6. Delete a **test** account that has a post, a story, a voice message and a document. Keep the links.
   After half an hour they should answer "not found", apart from what the cache still has.
7. Call an iPhone that is locked: it rings and shows the name. Hang up: the banner changes to "Missed
   voice call". Call an Android phone: everything as before.
8. Buy the smallest business plan on the website: it is active right after the payment.
9. `GET /api/v1/admin/monitoring/metrics` shows under `contentFilter` how many texts were refused, by
   place and kind. The numbers start again when the server does. The texts themselves are never
   written down.

## Going back to the version before

Possible at any time. Files that were removed stay removed. Accounts without a phone number go on
working. The files still on the list then wait until this version runs again.
