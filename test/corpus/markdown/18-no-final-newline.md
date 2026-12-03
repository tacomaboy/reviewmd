- Added support for dynamic theme injection via CSS variables at runtime  
- Introduced new `useDebounceAsync` hook for handling debounced async operations  
- Added visual feedback (micro-animations) to button press states  
- Added localized string keys for 12 new languages, including Hindi, Bengali, and Swahili  
- Added experimental WebSocket reconnection strategy with exponential backoff  

- Changed default pagination size from 20 to 15 items per page  
- Changed `fetchUser()` to accept optional `cachePolicy` parameter (`reload`, `force-cache`, `no-cache`)  
- Changed modal backdrop blur intensity from `blur(8px)` to `blur(6px)` for improved performance  
- Changed form field validation timing: now triggers on `blur` instead of `change` for improved UX  
- Changed icon library from FontAwesome to Tabler Icons to reduce bundle size by ~18%  

- Fixed memory leak in `usePolling` hook when component unmounted mid-poll  
- Fixed race condition in `MultiSelect` component causing duplicate selections  
- Fixed incorrect timezone handling in date range selectors (previously assumed UTC)  
- Fixed typo in error message: “Authentcation failed” → “Authentication failed”  
- Fixed layout shift on mobile when keyboard appears during form input