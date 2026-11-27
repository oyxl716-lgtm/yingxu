from PIL import Image,ImageDraw
from pathlib import Path
out=Path(__file__).resolve().parent.parent/'assets';out.mkdir(exist_ok=True)
im=Image.new('RGBA',(256,256));d=ImageDraw.Draw(im)
d.rounded_rectangle((4,4,252,252),radius=61,fill='#A9E2C7')
d.rounded_rectangle((61,87,195,190),radius=13,outline='#193C2C',width=11)
d.polygon([(60,80),(187,47),(198,84),(71,117)],fill='#193C2C')
for x,y in [(82,73),(124,62),(166,51)]:
    d.polygon([(x,y),(x+15,y-4),(x+35,y+28),(x+19,y+5+27)],fill='#A9E2C7')
d.polygon([(111,126),(111,163),(143,144)],fill='#193C2C')
im.save(out/'icon.png');im.save(out/'icon.ico',sizes=[(16,16),(24,24),(32,32),(48,48),(64,64),(128,128),(256,256)])
