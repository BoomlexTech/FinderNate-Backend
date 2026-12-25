# Pictures for older phones

Photos are stored as AVIF. iPhones can show that from iOS 16 on, Android phones from Android 12 on. On
older ones most photos in the app are an empty box, and in India many people use such phones.

This release gives those phones the same photos as WebP, which the app can show on every phone. The app
asks for them only on a phone that cannot show AVIF. All other phones and the website get exactly the
same addresses and answers as before.

Nothing has to be changed in the database, and no new password or key is needed.

**First this server, then the app.** A new app that meets an older server shows what it shows today: an
empty box.

## 1. What it does

Every AVIF photo can have a second version next to it in the storage:

    posts/1790000000000-….avif           the photo, as before
    posts/1790000000000-….compat.webp    the same for older phones

It is WebP at quality 75, and its longer side has at most 1280 pixels. What is see-through stays
see-through, and nothing about the place or the camera is kept. The database does not know about it.

- **A new photo** gets its second version right after the upload. Whoever uploads does not wait for it,
  and if it fails the upload is still fine.
- **An older photo** gets it when the first older phone asks for it. The same goes for the rare photo
  that already comes as AVIF, and for one where something went wrong the first time.
- **The folder `documents`** (identity papers) never gets any.

### GET /api/v1/media/compat?url=…

`url` is the address of the `.avif` photo, URL-encoded. No sign-in is needed, because guests see the feed
too. The app asks the CDN for the second version first and comes here only when the CDN does not have it.

| Answer | When |
| --- | --- |
| 200 | The WebP. A phone may keep it for a year |
| 400 | This is not the address of one of our AVIF photos |
| 404 | The photo does not exist, or it cannot be converted (broken, more than 10 MB or 13 million pixels) |
| 429 | More than 1200 requests in one minute from one address. A mobile operator can have thousands of phones behind one address, so this only stops scripts |
| 503 | Too busy, or the storage does not answer. The app waits three seconds and tries once more |

Everybody can use it, so it is kept small:

- It never opens the address it is given. It takes the name of the file out of it, and only if the
  address is on our own CDN (`BUNNY_CDN_URL`) and the name is one this server gives out. The file is
  then read from our own storage.
- Only a real AVIF is opened. A drawing (SVG) that pretends to be one is refused: a small one could take
  all the memory of the server.
- A photo is converted once, also when many phones ask at the same moment. After that the CDN has it.
- Two photos at a time. Whoever has waited for five seconds gets the 503.
- A photo that does not exist is not looked for again for ten minutes, and takes nobody's turn.
- It reads from the storage over at most 30 connections. Bunny allows 100 at once from one address, which
  is all of this server, and refuses everything above that. The rest stays free for uploads.

### Deleting

Whenever a photo is deleted, its second version goes with it: post, story, message, draft, Bin, by an
admin, or with the whole account. That also holds when the second version is just being made at that
moment. If the photo is gone and the second version cannot be deleted, it is put on the list of the job
that removes the files of deleted accounts, and goes ten minutes later, even if an order or a message still
has the address of the photo (not while `ACCOUNT_FILE_REMOVAL_ENABLED` is `false`). If the photo itself
cannot be deleted, both stay, as the photo does today.

As with the photos themselves, the CDN may show a file it has in its cache for a while longer to
somebody who has the exact link.

## 2. What it costs

Measured on a Mac with seven real photos, one processor core per photo. A small rented server may need
two or three times as long.

| | The photo (AVIF, 1920 pixels), as today | The second version |
| --- | --- | --- |
| Processor time | 3.3 seconds | 0.12 seconds (0.06 to 0.18) |
| Size | 197 KB | 109 KB (13 to 257) |
| Memory while it is made | 170 MB | 80 MB |

- **Uploads** are 3 to 4 % more work for the server. For one photo the person waits exactly as long as
  before. For ten photos at once it was 11.7 instead of 11.5 seconds, because the second versions of the
  first ones are made while the last ones are still being stored.
- **Storage** for photos grows by about half. 10,000 photos need 1.1 GB more, which is a few US cents a
  month.
- **Older photos:** the first person who sees one on such a phone waits a fraction of a second longer
  for it. Everybody after that gets it from the CDN. A feed page of 20 photos that all have no second
  version yet took two seconds in all.
- **All older photos together:** 1,000 photos are two minutes of work for one processor core, 10,000
  photos twenty minutes. It is spread over the days after the release, and only for photos that somebody
  with an older phone really looks at.

That is why there is **no job that makes them in advance**. It would save the first person a fraction of
a second per photo, once, and in return it would store a second version of every old photo, whether
anybody ever asks for it or not. Whoever wants the newest photos ready before the app is out asks the
address above for each of them once.

It is worth doing that once for the photos of the feed, before the new app is out. In a test 60 older
phones opened the app within the same minute, with 300 photos that had no second version yet. Usually up
to 13 % of the pictures stayed empty at that first look, and after the minute nearly all 300 photos were
ready. While the computer was busy with other things, half to two thirds stayed empty, and only 70 to 140
photos were ready.

## 3. Setting

An admin setting, like the listing fees. If the admin panel does not list it yet, it is added once with
`POST /api/v1/admin/settings` and `{ "key": "COMPAT_PICTURES_ENABLED", "value": false }`, and changed after
that with `PUT /api/v1/admin/settings/COMPAT_PICTURES_ENABLED` and `{ "value": true }`. A change takes
effect within a minute.

| Setting | Without it | What it does |
| --- | --- | --- |
| `COMPAT_PICTURES_ENABLED` | on | `false`: no second versions are made any more, neither at upload nor when a phone asks (503). Those there are stay and are shown |

## 4. Other places that hand out pictures

| Place | What it uses | Changed? |
| --- | --- | --- |
| E-mails | No pictures at all | No |
| Notifications | Only the company logo, a PNG. The photo of the sender or caller is an address for the app, which asks for the second version itself | No |
| Previews of shared links | The website makes them (`/r/…`) and uses the AVIF photo. According to public sources WhatsApp and Facebook show that, while iMessage, Slack and others do not. All of them show WebP, which the address above gives | No, that is a change of the website |
| The website | The AVIF photo. Browsers on iPhones before iOS 16 cannot show it either | No, that is a change of the website. If its pages are to show pictures from the address above, the answer also needs the header `Cross-Origin-Resource-Policy: cross-origin` |

## 5. After it is live

1. Take the address of an older photo from the feed (it ends in `.avif`) and open
   `https://<this server>/api/v1/media/compat?url=<that address>` in a browser: the photo appears. Until
   now this server only wrote and deleted in the storage, this is the first time it reads there. If the
   answer is 503, the log says why (a 401 means that its key may not read).
2. A few seconds later open the photo's own address with `.compat.webp` in place of `.avif`: the CDN has
   it now. If it still says "not found" after a minute, look for `[compat-picture]` in the log. If there
   is nothing, the CDN remembers for too long that the file was missing (in its panel: caching of error
   answers).
3. Post a new photo. After a few seconds its `.compat.webp` is there without anybody having asked.
4. Delete that post, and delete it from the Bin too: both files are gone from the storage. Look in the
   panel of the storage, because the CDN may still have them in its cache.
5. The log. `[compat-picture] … cannot be converted` now and then is a broken file. Many lines `… could
   not be read from storage` mean that the storage has trouble or its key is no longer valid.
6. On a real older phone (Android 7 to 11, or an iPhone with iOS 15): the home feed, profile pictures, a
   story, a photo in a chat.

## 6. How to undo it

- **At once, without a new release:** set `COMPAT_PICTURES_ENABLED` to `false`. Older phones keep the
  photos that already have a second version. The others are empty boxes, as before.
- **Going back to the version before** is possible at any time. One thing to know: the version before
  does not know the second versions. When a photo is deleted while it runs, the second version stays in
  the storage. So afterwards, delete the files that end in `.compat.webp` from the storage. That is safe
  at any time: this version makes them again when they are needed.
