# Bright Data Scraping Browser (Browser API) Testing Suite

এই ফোল্ডারটি সম্পূর্ণ আলাদা এবং আইসোলেটেড (Isolated)। প্রোডাকশনের মূল স্ক্রিপ্ট বা PM2 বটের কোনো ফাইলে এখানে কোনো পরিবর্তন করা হয়নি।

---

## ১. Bright Data Scraping Browser কী এবং কীভাবে কাজ করে?

Bright Data **Scraping Browser** (বা Browser API) হলো তাদের ক্লাউডে চলা হেডলেস ক্রোমিয়াম ব্রাউজার। 
- লোকাল সার্ভারে কোনো ক্রোমিয়াম চালাতে হয় না।
- ব্রাউজারটি ক্লাউডে চালু থাকে এবং আমরা লোকাল নোডজেএস থেকে **WebSocket (CDP)** দিয়ে `wss://...:9222` পোর্টে কানেক্ট করে অটোমেশন চালাই।
- ক্লাউডফ্লেয়ার (Cloudflare Turnstile), ফিঙ্গারপ্রিন্ট স্পুফিং ইত্যাদি ব্রাইট ডাটা নিজেই ক্লাউডে হ্যান্ডেল করে।

---

## ২. সেটআপ ও কনফিগারেশন

১. প্রথমে `test/.env.test.example` ফাইলটি কপি করে `test/.env.test` তৈরি করুন:
```bash
cp test/.env.test.example test/.env.test
```

২. `test/.env.test` ফাইলটি ওপেন করে আপনার Bright Data Scraping Browser জোনের ইউজারনেম ও পাসওয়ার্ড দিন:
```env
BRD_BROWSER_HOST=brd.superproxy.io
BRD_BROWSER_PORT=9222
BRD_BROWSER_USERNAME=brd-customer-XXXXX-zone-scraping_browser1
BRD_BROWSER_PASSWORD=your_zone_password
BRD_BROWSER_COUNTRY=us
```
> **গুরুত্বপূর্ণ নোট:** ব্রাইট ডাটার ড্যাশবোর্ডে গিয়ে একটি **"Scraping Browser"** জোন তৈরি করতে হবে (এটি সাধারণ Residential বা ISP প্রক্সি নয়, Scraping Browser-এর জন্য পোর্ট ৯২২২ এবং WebSocket প্রয়োজন হয়)।

---

## ৩. টেস্ট চালানোর উপায়

### টেস্ট ১: Quick Sanity & IP Check (রিমোট ব্রাউজার কানেকশন টেস্ট)
রিমোট ব্রাউজার ঠিকমতো কানেক্ট হচ্ছে কিনা এবং রিমোট আইপি/কান্ট্রি কী আসছে তা মাত্র ৫-১০ সেকেন্ডে দেখতে:
```bash
node test/test_ip.js
```
এটি রিমোট ব্রাউজারের আইপি প্রিন্ট করবে এবং একটি টেস্ট স্ক্রিনশট `test/ip_test.png` হিসেবে সেভ করবে।

---

### টেস্ট ২: Full Shortlink Resolution (সম্পূর্ণ লিঙ্ক এক্সপ্যান্ড টেস্ট)
Scraping Browser দিয়ে পুরো ৩-ধাপের GPLinks শর্টলিঙ্ক টেস্ট করতে:
```bash
node test/test_expand.js https://gplinks.co/B1C15
```
এটি ধাপে ধাপে:
1. রিমোট ব্রাউজারে Phase 1 (Gate Bypass) করবে।
2. Phase 2-এর পাবলিশার কাউন্টডাউন ও বাটন ক্লিক করবে।
3. Phase 3-তে Turnstile সলভ ও ফাইনাল লিঙ্ক এক্সট্রাক্ট করবে।
4. স্ক্রিনশটগুলো `test/` ফোল্ডারে সেভ করবে (`phase1_landed.png`, `phase3_final.png`)।

---

## ৪. বর্তমান প্রোডাকশন সেটআপ বনাম Scraping Browser

| বৈশিষ্ট্য | বর্তমান প্রোডাকশন সেটআপ (মূল বট) | Bright Data Scraping Browser |
| :--- | :--- | :--- |
| **ব্রাউজার কোথায় চলে** | লোকাল সার্ভার (Xvfb Virtual Screen) | Bright Data Cloud (রিমোট সার্ভারে) |
| **কানেকশন মেথড** | HTTP Proxy (`brd.superproxy.io:22225`) | WebSocket CDP (`wss://...:9222`) |
| **ব্যান্ডউইথ কন্ট্রোল** | Smart Mocking (০ বাইট অ্যাড ব্যান্ডউইথ) | ক্লাউড ডাটা ব্যান্ডউইথ |
| **কস্ট / খরচ** | অনেক কম (শুধু প্রক্সি ডাটা) | বেশি (ব্রাউজার আওয়ার্স + ডাটা চার্জ) |
| **টার্নস্টাইল সলভিং** | লোকাল `puppeteer-real-browser` (২-৪ সেকেন্ড) | ব্রাইট ডাটার রিমোট ক্যাপচা সলভার |
