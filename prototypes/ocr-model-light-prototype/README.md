# OCR model/light prototype (throwaway)

**Question:** Given the saved verification images, what model and preprocessing
pipeline are the best starting point for accurate, lightweight recognition?

Run:

```powershell
npm run prototype:ocr
```

The prototype inspects every PNG in `reports/verification-samples`, reports image
quality problems, and prints a concrete model/preprocessing recommendation.
It does not submit verification answers or connect to the live site.

