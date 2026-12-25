# Working together on a project

[Deutsch](zusammenarbeit.md)

## Account and dashboard

Open the account invite link from your administrator. Under **Create account**, enter your name, email and password. Choose **Sign in** to open the dashboard. Choose German or English for your account under **Account → Profile → Language**.

Choose **New project** to start a project or **Upload ZIP** to upload an existing project folder as a ZIP. Find your projects under **Owned by me** or **Shared with me**. Choose **Open** to start working or **Download ZIP** to get a copy. As the owner, you can also choose **Rename** or **Delete**. Deleting a project removes access for all members.

## Share a project

| Role under **Share** | What you can do |
|---|---|
| Read | View files and the PDF. |
| Comment | Also comment, reply and suggest text changes. |
| Edit | Also edit text and files, accept or reject suggestions and resolve comments. |
| Owner | Also manage members and invites, transfer ownership and delete the project. |

As the owner, choose **Share → Add person**. Enter the email of an existing account, choose the role and select **Add**. Under **Members**, you can change roles or remove people.

To invite someone by link, choose **New invite link**. Set the role and expiry. You can restrict the link to an email address or limit the number of uses. Choose **Create link**, then **Copy link** while the link is visible. The recipient opens the link, checks the project and role, and selects **Join**. You can revoke outstanding links under **Invite links**.

## Write and review

The icon rail on the left opens **Files**, **Search**, **Chat** and **Help**. The document's **Outline** sits below the file tree; a click jumps to the heading. The house at the top left leads back to the project list. Upload images and other files with the arrow above the file tree, or drag them (whole folders, too) onto the tree or a folder in it; this needs at least the edit role. Default limits: 100 MB per file, 200 MB at once, 500 MB per project; Typst in the browser cannot use files over 50 MB. Select a source file in the file tree. Everyone sees edits live. Review cards sit in the margin beside the text they refer to. The browser compiles Typst using WebAssembly. The three icons at the top right switch between **Editor**, **Both** (editor and PDF side by side) and **PDF**. The PDF follows every change by itself; ⌘S compiles again if needed. The bar above the PDF has logs, PDF download, zoom and the page number. The bar above the text sets headings, bold, italics, lists and formulas and inserts links, references, figures and tables; Tab moves through the parts to fill in. Narrow windows show fewer buttons.

- Select text and open the comment box at the selection. Write your comment and choose **Comment**. Choose **Reply** to continue the thread. Type `@` and select a member to mention them.
- With editing permission, choose **Resolve** to close the thread. Find it later under **Resolved comments** and choose **Reopen** to resume the discussion.
- Under **Track changes**, owners and editors can turn tracking on or off for **Everyone** or for individual people. Choose **same as everyone** to use the shared setting. Text changes by people with the **Comment** role always become suggestions. With editing permission, review each card and choose **Accept** or **Reject**.
- In **Review**, **File** covers the current file. **Overview** lists threads across the project. Filter by **Open**, **Resolved** or **All** and select a thread to jump to its text.

## Chat, notifications and history

Open **Chat** to message the whole project. Choose **Send** to post or press Shift+Enter for a new line. The **Notifications** bell shows mentions, replies and projects shared with you. Choose **Mark all as read** to clear the unread count.

Open **History**, enter a **Snapshot message** and select **Save snapshot**. Select a version to see its changed files. Choose **Compare with current version** to see how the working copy differs. To restore one file, open its comparison, choose **Restore this version** and confirm the filename. Quire saves a snapshot first.

## Desktop app and Claude

For local work, open the project folder directly. Keep the hidden `.quire/` folder with its local project data and history. For a server project, create a token in the web app under **Account → Access tokens** and copy it while it is visible. In the desktop app, choose **Connect to Quire Server …** and enter the server address and token. Choose your project under **Open server projects …**.

Claude Code can use the desktop app’s MCP server to read the open project, compile it and suggest edits. Local and server projects use the same tools. In a server project, everyone sees suggestions by “Claude (KI)” live in Review. The web app itself has no AI.

## Move from the old Cloud mode

The single-project server `quire-collab-server` and the Local/Cloud switch have been removed. Set up the new server and the owner’s account. As the owner, import the complete project folder including `.quire/`. Replace the placeholders with the folder path and the email of the owner’s account.

```sh
quire-server import <folder> --owner <email>
```

Share the imported project again. Other members open it in the web app or sign in to the server from the desktop app. [Set up the server](hosting.en.md)
