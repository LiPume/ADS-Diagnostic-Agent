// Print the actual manual and source listing. Keep every source line inside the A4 content area.
const { chromium } = require("../.local/frontend/node_modules/playwright");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const fs = require("node:fs/promises");
(async () => {
  const out = path.resolve(__dirname, "../private-delivery");
  const browser = await chromium.launch({channel:process.env.PW_CHANNEL || "chrome"});
  try {
    for (const name of ["软件操作说明书","源程序鉴别材料"]) {
      const page = await browser.newPage();
      await page.goto(pathToFileURL(path.join(out,name+".html")).href);
      await page.emulateMedia({media:"print"});
      await page.evaluate(()=>document.fonts.ready);
      const stats = await page.evaluate(()=>{
        return Array.from(document.querySelectorAll(".sheet")).map((sheet,index)=>{
          const listing=sheet.querySelector(".listing");
          const last=sheet.querySelector("footer").previousElementSibling;
          const limit=sheet.querySelector("footer").getBoundingClientRect().top-10;
          let size=7.5;
          while(listing && last.getBoundingClientRect().bottom>limit && size>6.3){
            size-=.1; listing.style.fontSize=size+"pt";
          }
          if(last.getBoundingClientRect().bottom>limit || Array.from(sheet.querySelectorAll("img")).some(x=>!x.naturalWidth))
            throw Error("页面溢出或缺少截图，第 "+(index+1)+" 页");
          return size;
        });
      });
      await page.pdf({path:path.join(out,name+".pdf"),printBackground:true,preferCSSPageSize:true,tagged:true});
      console.log(name,stats.length,"pages", "min code pt",Math.min(...stats).toFixed(1));
      await page.close();
    }
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
