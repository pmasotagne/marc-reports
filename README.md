# MARC Reports CloudApp

<img align="center" src="./cloudapp/src/assets/logo.png" width="250" alt="MARC Reports logo">

**Explore, analyse and export MARC data from Alma sets.**

**MARC Reports** ([GitHub repository](https://github.com/pmasotagne/marc-reports)) is an [Ex Libris Alma CloudApp](https://developers.exlibrisgroup.com/cloudapps/) that lets you explore and generate custom reports from the MARC data in Alma sets. Select tags and subfields, apply filters, compare values and inspect field coverage. Supports bibliographic, holdings and authority records, with CSV, TSV or TXT export and SFTP delivery.

---

## 📖 Guide Documentation

This README introduces the reporting workflow, available features and configuration options. Detailed implementation and usage notes are available in the [project documentation](README.md). Instructions for deploying the PHP SFTP backend are available in [server/README.md](server/README.md).

---

## ⚙️ Supported Features

- **Reports from Alma sets:** Select active bibliographic, holdings or authority sets. Search by name, identifier or description, filter by set and record type, and browse the results in pages.
- **Custom MARC columns:** Choose tags and subfields, preserve repeated fields and configure separators. Include control fields, indicators and optional Leader or Network Zone identifiers.
- **Wildcard tags:** Use patterns such as `1??` or `65?` to discover matching tags. Each detected tag becomes a separate output column.
- **Tag detection and coverage:** Inspect the number and percentage of records containing data in each column, view a sample value and select the columns to export.
- **Reusable templates:** Start from five institutional templates for each record type, managed by administrators. Keep personal templates per user, or copy institutional templates into personal versions. Templates retain column selections and report options.
- **Calculated columns:** Combine MARC values, select the first non-empty value or extract positions from control fields.
- **Grouped filters:** Choose AND/OR individually between conditions or subgroups, with options for subfields, indicators, repeated fields and control-field positions.
- **Field comparisons:** Compare two MARC fields or expressions and optionally report only differences.
- **Value analysis:** Generate lists of unique values, frequency tables or values shared by different records.
- **Preview and export:** Browse blocks of 10 members, look up an identifier or find a sample with data. Export CSV, TSV or TXT files, with SFTP delivery available to all users once configured by an administrator.
- **Results and recovery:** Review execution summaries, export record errors, reprocess failed members and resume interrupted SFTP generation.

---

## 🧑‍💼 Required Roles and Permissions

Access to Alma sets and records depends on the signed-in user's permissions. Requests run in that user's Alma context. Reading records and generating local reports do not require an administrator role.

| Action | Regular user | General System Administrator |
| --- | --- | --- |
| Browse sets, preview and generate local reports within the supported size limit | Yes | Yes |
| View and apply institutional templates | Yes | Yes |
| Create, edit, delete and import/export personal templates | Yes | Yes |
| Copy an institutional template into a personal version | Yes | Yes |
| Create, edit, delete and import institutional templates | No | Yes |
| Configure and test the SFTP connection in Settings | No | Yes |
| Generate, send, retry and resume SFTP reports using the shared connection | Yes | Yes |

Administrative access is determined by Alma's `user.isAdmin` flag. The in-app **Settings** link is available to all users; institutional templates are read-only for regular users, and the SFTP tab is hidden. Permissions are also checked in the corresponding operations, not only in the visible controls.

Sets with **more than 100,000 members** require generation with direct SFTP upload. Any user can run this operation once an administrator has configured the shared connection. SFTP credentials must permit access to the configured destination.

---

## 🚀 How to Use

1. **Open MARC Reports in Alma.** Launch the CloudApp from the Cloud Apps menu.
2. **Select a set.** Choose an active bibliographic, holdings or authority set. The selection list does not display member counts; the count is retrieved after selecting a set.
3. **Define the report.** Apply a compatible institutional or personal template, or enter MARC tags and subfields. Open **Advanced options** for calculated columns, filters, field comparisons and value analysis. Use **Export options** for file format, separators, optional columns and the row limit per file.
4. **Detect and select columns, if needed.** **Detect tags** appears when an output tag contains a wildcard. Use it to review coverage and sample values, then choose the columns to export. Detection retrieves the full set and temporarily retains its MARC data for reuse, subject to the limits below.
5. **Preview the output.** Use the controls inside the preview to browse blocks of 10 set members or look up a record by identifier. The separate sample action checks at most 200 members from the start of the set for records with data. Member ranges and resulting row counts are shown separately; empty blocks keep their navigation controls. The preview applies the report's filtering and extraction rules, and value analyses describe only the consulted sample.
6. **Generate the report.** Generate files for download. Any user can instead generate and send via the institution’s configured SFTP connection, or upload files that are still held locally after generation.
7. **Review the results.** Check processed records, exported rows, skipped records and errors. Download the error list or reprocess failed members when necessary.

For holdings sets, the default scope is **only the holdings that belong to the selected set**. The optional expanded scope includes all holdings of the related bibliographic records. Expanded holdings are deduplicated by bibliographic and holding identifier.

Set the maximum number of data rows per file in **Export options**: whole numbers from **10 to 20,000**, excluding the header. The same setting applies to local files and SFTP delivery; there is no separate SFTP row-limit setting. Empty, fractional or out-of-range values must be corrected before generation or template saving.

---

## 👁️ Preview

The **Preview results** button opens a dialog containing all preview controls:

- **By members:** browse consecutive blocks of 10 set members with **First block**, **Previous** and **Next**. The final block may contain fewer members. Opening the preview starts at the first block.
- **By identifier:** enter an MMS ID, holding ID or authority ID and submit the lookup. This mode has no pagination.
- **Find a sample with data:** scan from the start of the set, checking up to **200 members**, and stop when at least 10 records with selected-field data have been collected. This is a sample, not a consecutive page of results.

The preview distinguishes **members checked** from **resulting rows**. Filters can reduce the output, while expanded holdings can produce several rows per member. Empty blocks are valid results and remain navigable. Retrieval failures and excluded records appear in the counts; request errors offer a retry.

Unique-value, frequency and duplicate-value previews analyse only the consulted sample, not the entire set. Displayed cell values are truncated for readability; generated files retain their complete contents.

---

## 🔎 MARC Fields, Filters and Analysis

Examples of output field specifications:

| Specification | Result |
| --- | --- |
| `245$a$b` | Selected title subfields. |
| `852$b$c$h$i` | Selected location and call-number subfields. |
| `008` | Complete control-field value. |
| `00?` | Separate columns for matching control-field tags found in the records. |
| `1??` | Separate columns for the matching tags found between `100` and `199`. |
| `65?` | Separate columns for the matching tags found between `650` and `659`. |

For control fields such as `001`, `008` or `00?`, leave subfields blank. The first character of a wildcard tag must be a digit. `?` can replace a digit in the second or third position. Wildcards apply to output fields; filters and calculated expressions use exact tags. Repeated occurrences of the same field share a cell, separated by the configured separator.

Calculated-column examples include:

```text
245a + " " + 245b
100a or 110a
008[7-10]
```

Control-field positions are zero-based and inclusive. The last example extracts the four characters at positions 7–10 of `008`.

Filters support existence checks, text comparisons and lists of values. Each condition or subgroup after the first has its own AND/OR join. AND takes precedence over OR: `A OR B AND C` means `A OR (B AND C)`. Up to three levels of nested subgroups allow other explicit groupings. Existing group-based and legacy expressions retain their original meaning. Repeated-field options allow matching any occurrence, all occurrences or the combined cell text.

Field comparisons are textual and exact. For example, comparing `008[7-10]` with `264c` treats `2024` and `2024` as equal, while `2024` and `[2024]` differ. Comparison output includes both values and the result.

Unique-value, frequency and duplicate-value analyses operate on the **complete value of the selected cell**, after filters and empty-row handling. They do not split repeated MARC occurrences into separate values. Duplicate-value results require at least two distinct record identifiers.

---

## 📋 Templates

Templates are organised by a single record type: **Bibliographic**, **Holdings** or **Authorities**. The report screen shows templates compatible with the selected set.

The initial institutional catalog contains five templates for each type. It is created when an administrator first loads the app, and later edits and deletions are preserved:

| Bibliographic | Holdings | Authorities |
| --- | --- | --- |
| Title and contributors | Location and call number | Authorised headings |
| ISBN, ISSN and other identifiers | Holdings summary | Variant names and terms |
| Publication and physical description | Enumeration and chronology | Related headings |
| Subjects and genres | Acquisition, provenance and preservation | Sources and notes |
| Links and access conditions | Notes and access | Identifiers and control data |

Institutional templates are shared through `CloudAppConfigService`; personal templates use `CloudAppSettingsService` for the signed-in user. Existing user templates remain personal. Any user can copy an institutional template into a separate personal version. Saving the current report always creates a personal template.

Templates retain fields, wildcard patterns, calculated expressions, filters, output options and analysis settings. Templates can be saved from the current report and managed from **Settings**, which opens on institutional templates. Switch between **Institutional templates** and **My templates**, then select a record-type card to filter the list and editor. Drafts are preserved separately by scope and record type. Import/export uses JSON; exporting the list includes the selected record type and scope.

---

## ⚙️ Settings and SFTP Delivery

The **Settings** page separates institutional and personal templates. The SFTP tab is available only to the General System Administrator. The connection, including the password or private key, is saved in institutional configuration so all users can send files. Only an administrator can change it. With the current PHP backend, credentials are sent from the browser and are therefore accessible to users who use the connection; restricting the Settings tab does not conceal them. Credentials are excluded from the local browser fallback. For SFTP delivery, configure:

- SFTP host and port.
- Username and password or a supported private key.
- Remote directory.
- HTTPS URL of the deployed PHP backend.

You can use the **Ex Libris SFTP service** or another compatible SFTP destination. The PHP backend bridges HTTPS requests from the CloudApp to the SFTP server.

The backend script is included at **[server/sftp-backend.php](server/sftp-backend.php)**. Deploy it on an HTTPS server and enter that installation's full URL in **SFTP backend URL**. Private keys supplied as text require phpseclib 3; password authentication can also use the PHP ssh2 extension. See the [PHP backend documentation](server/README.md) for deployment details.

After upgrading from the version that kept credentials private to each administrator, an administrator must save the SFTP configuration again to make the connection available to everyone. Existing private credentials are not published automatically. Users with an already open CloudApp should reopen it to load the updated connection.

Use **Test connection** in the administrator’s SFTP settings to check connectivity and authentication. A successful connection does not by itself confirm write access to the remote directory. The server running PHP must be able to resolve the destination hostname and connect to its configured TCP port.

---

**Author:** Pau Masot Agné.  
**License:** [MIT](LICENSE).

For more information about the platform, visit the [Ex Libris Developer Network](https://developers.exlibrisgroup.com/cloudapps/).
