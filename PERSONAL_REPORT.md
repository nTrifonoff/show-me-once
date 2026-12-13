The assignment/project was actually super interesting and I've never done anything similar before, nor worked with extensions or Manifest v3.

The approach I took was first trying to understand what we actually want as an end product and understand more about the hint that was given. I've worked closely with AI to actually find answers to my questions. For example I wasn't aware of the "isTrusted" before, so the hint was a nice clue that helped me early to research more about the CDP instead of basic JavaScript click events.

I had a hard time choosing WebSocket over Native Messaging and cohse WebSocket because of the easier installation process for the end user.

I then had issues with reliable replay, because it's not as easy for the browser to find an element and click it, but also it needs to make sure its the correct element and the action succeeded, so we had to use a combination of HTML attributes, roles, labels and so on to identify the correct elements and if no such to just stop the execution.

Once I've done the necessary research, I created a plan to follow step by step with small implementations at a time. It took a lot of testing after each step and I wasn't sure if I should actually create a specific skills for the whole workflow but felt it was unnecessary as we wanted to keep the project as small as possible. Surprisingly, at the end the demo was really hard for mainly because I was trying to fit it just under 5 minutes.
