---
title: Writing content
description: The Markdown features pages can use, with examples.
sidebar_position: 3
tags:
  - authoring
  - markdown
---

# Static Site Generator Documentation

This page demonstrates the supported Markdown features for content authoring in our static-site generator.

## Front Matter

All pages require YAML front matter at the top of the file.  
The following fields are required:

- `title`: The page title (used in `<title>` and navigation)
- `description`: A brief summary for SEO and previews  
- `sidebar_position`: Controls ordering in the sidebar (integer)
- `tags`: A list of keywords for categorization

Example front matter:

```yaml
title: Markdown Features
description: A reference guide for supported Markdown syntax
sidebar_position: 3
tags:
  - markdown
  - syntax
  - authoring
```

## Text Formatting

Use **bold** for emphasis, *italic* for subtle emphasis,  
and `code` for inline code snippets.

Hard line breaks are created with two trailing spaces[^1].  
This allows precise control over line breaks in paragraphs.

## Nested Lists

1. First-level item
   - Second-level item
     1. Third-level item
     2. Another third-level item
   - Another second-level item
2. Second first-level item

## Images

![A screenshot of the editor interface](/images/editor.png "Editor interface with syntax highlighting")

---

## Data Table

| Feature          | Syntax Example             | Notes                     |
|------------------|----------------------------|---------------------------|
| Bold text        | `**bold**`                 | Strong emphasis           |
| Italic text      | `*italic*`                 | Emphasis                  |
| Inline code      | `` `code` ``               | Monospace font            |
| Escaped pipe     | `\|`                       | Use `\` to escape `\|`    |

## Footnotes

This paragraph contains a footnote[^2] with multiple paragraphs.

[^1]: This is the first footnote.  
    It spans multiple lines and includes additional context.

[^2]: The footnote content begins here.  
    It supports multiple paragraphs, just like regular prose.  
    Each new paragraph starts with a blank line above it.

[^1]: This demonstrates how hard line breaks work in Markdown.  
    They preserve layout without requiring `<br>` tags.