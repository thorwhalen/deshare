# Changelog

## Unreleased

Changed results:

- Other pages of Google Drive, Dropbox and iCloud (`drive.google.com/drive/my-drive`, `www.dropbox.com/home`, `www.icloud.com/photos/`) resolve to `read: 'none'` with the provider and a reason. They used to come back as a playable plain file.
- `list` of a feed longer than 16 MB fails with `too-large`. Feeds were cut at 2 MB without a word; up to 16 MB they are now read whole.
- `410` is `not-found` for every provider's download, and a Dropbox server error is `bad-response` rather than `refused`.
- `deshare <command>` without a link exits 2 (it exited 0).

Fixed:

- Drive links that carry the account's domain (`drive.google.com/a/example.com/file/d/...`) are the file or folder they name.
- Feeds and pages are decoded in the character set their header or the document declares, else as UTF-8.
